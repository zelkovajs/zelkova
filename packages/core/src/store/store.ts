import { Kysely, sql } from 'kysely';

import { ZelkovaError, standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { Clock, OutputLine } from '../contracts/index.js';

import { toStoreError } from './connection.js';
import type { Listener, StoreConnection } from './connection.js';
import { createCrypto } from './crypto.js';
import type { Database } from './database.js';
import { openDataKeyring, rewrapDataKeys } from './data-keys.js';
import type { RewrapResult } from './data-keys.js';
import { applyMigrations, findPendingMigrations, pendingMigrationsError, withStoreContribution } from './migrations.js';
import type { ApplyResult } from './migrations.js';
import { SECRETS_CHANNEL, createSecretStore } from './secrets.js';
import type { AdminLogWriter, SecretStoreInternals } from './secrets.js';
import { assertMasterKeyProviderAllowed, resolveStoreSettings } from './settings.js';
import type { StoreSettings, StoreSettingsInput } from './settings.js';
import type { MasterKeyProvider, StoreContribution, SystemStore } from './types.js';

export interface StoreOptions {
  connection: StoreConnection;
  masterKeyProvider: MasterKeyProvider;
  /**
   * The contribution of each other module, in the order of the application module.
   * The store adds its own contribution first.
   */
  contributions?: readonly StoreContribution[];
  /** The `store` section of the configuration. */
  settings?: StoreSettingsInput;
  clock?: Clock;
  /** The value of `NODE_ENV`. The default is `process.env.NODE_ENV`. */
  nodeEnv?: string | undefined;
  /** How long startup waits for PostgreSQL. The default is 30 seconds. */
  connectTimeoutMs?: number;
  /** Receives each operational line. The default writes to standard output. */
  out?: OutputLine;
}

/** A system store that `openSystemStore` opened. */
export interface OpenSystemStore extends SystemStore {
  /** Gives the store the logger for the admin entries of `secrets.put` and `secrets.delete`. */
  attachLogger(logger: AdminLogWriter): void;
  /**
   * Calls the listener with the name of each secret that changed on any instance. The
   * `zelkova_secrets` notification carries the name. Returns a function that removes
   * the listener. This method is an addition to the spec.
   *
   * The secret listener can lose its connection, and PostgreSQL then drops each
   * notification. So when the listener connects again, this method calls the listener
   * once with the name of each stored secret. Such a name possibly did not change.
   */
  onSecretChange(listener: SecretChangeListener): () => void;
  /** Stops the listener and ends the connection pool. */
  close(): Promise<void>;
}

/** Receives the name of a secret that changed. It must not throw. */
export type SecretChangeListener = (name: string) => void;

const CONNECT_RETRY_MS = 1_000;
const LISTEN_RETRY_MS = 5_000;
const KEY_SERVICE_PROBE_TTL_MS = 60_000;

/**
 * Opens the system store, as the startup steps of SPECS.md state:
 *
 * 1. Refuses the `env` master key provider when `NODE_ENV` is `production`. This
 *    check runs before the store opens a connection.
 * 2. Opens the pool, and waits up to 30 seconds for PostgreSQL.
 * 3. Refuses to start if the code has a migration that the database lacks.
 * 4. Unwraps each data key into memory.
 *
 * @throws {ZelkovaError} if a step fails. The application then exits.
 */
export async function openSystemStore(options: StoreOptions): Promise<OpenSystemStore> {
  assertMasterKeyProviderAllowed(options.masterKeyProvider.id, 'nodeEnv' in options ? options.nodeEnv : process.env['NODE_ENV']);
  const settings = resolveStoreSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const contributions = withStoreContribution(options.contributions ?? []);
  const db = new Kysely<Database>({ dialect: options.connection.createDialect() });
  try {
    await waitForDatabase(db, clock, options.connectTimeoutMs ?? 30_000);
    const pending = await findPendingMigrations(db, contributions);
    if (pending.length > 0) throw pendingMigrationsError(pending);
    return await buildStore(db, options, clock, contributions, settings, true);
  } catch (error) {
    await db.destroy().catch(() => {});
    throw error;
  }
}

export interface MigrateOptions extends StoreOptions {
  /** The logger for the admin entries that upgrade hooks write. */
  logger?: AdminLogWriter;
}

/**
 * The logic of `zelkova migrate`. Takes the advisory lock `zelkova.migrate`, checks the
 * checksums, applies each pending migration in its own transaction, runs the upgrade
 * hook of each module, and releases the lock.
 *
 * A failure leaves the earlier migrations applied. A second run continues from the failure.
 */
export async function migrate(options: MigrateOptions): Promise<ApplyResult> {
  assertMasterKeyProviderAllowed(options.masterKeyProvider.id, 'nodeEnv' in options ? options.nodeEnv : process.env['NODE_ENV']);
  const settings = resolveStoreSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const contributions = withStoreContribution(options.contributions ?? []);
  const db = new Kysely<Database>({ dialect: options.connection.createDialect() });
  try {
    await waitForDatabase(db, clock, options.connectTimeoutMs ?? 30_000);
    return await applyMigrations(db, contributions, clock, async () => {
      const hooks = contributions.filter((c) => c.upgrade !== undefined);
      if (hooks.length === 0) return;
      // The hooks get a store without a listener. The hooks do not read secrets from a cache.
      const store = await buildStore(db, options, clock, contributions, settings, false);
      if (options.logger !== undefined) store.attachLogger(options.logger);
      for (const contribution of hooks) {
        await contribution.upgrade?.(store);
      }
    });
  } finally {
    await db.destroy();
  }
}

export interface RewrapOptions {
  connection: StoreConnection;
  /** The master key that wraps the data keys now. */
  oldMasterKeyProvider: MasterKeyProvider;
  /** The master key that wraps the data keys after the command. */
  newMasterKeyProvider: MasterKeyProvider;
  /** The logger for the `keys.rewrap` admin entry. The entry commits with the new wraps. */
  logger: AdminLogWriter;
  /**
   * The contributions whose migrations the command needs: the contribution of the
   * logger, for the table of the admin entry. The store adds its own contribution first.
   */
  contributions?: readonly StoreContribution[];
  clock?: Clock;
  /** The value of `NODE_ENV`. The default is `process.env.NODE_ENV`. */
  nodeEnv?: string | undefined;
  /** How long the command waits for PostgreSQL. The default is 30 seconds. */
  connectTimeoutMs?: number;
}

/**
 * The logic of `zelkova keys rewrap`. Unwraps each data key with the old master key,
 * and wraps it with the new one, in one transaction. No encrypted row changes. The
 * migrations of the store and of `contributions` must be applied first. Other modules
 * do not matter, because the command writes only `data_keys` and its admin entry.
 * @throws {ZelkovaError} if a step fails. Then each data key stays as it was.
 */
export async function rewrapMasterKey(options: RewrapOptions): Promise<RewrapResult> {
  const nodeEnv = 'nodeEnv' in options ? options.nodeEnv : process.env['NODE_ENV'];
  assertMasterKeyProviderAllowed(options.oldMasterKeyProvider.id, nodeEnv);
  assertMasterKeyProviderAllowed(options.newMasterKeyProvider.id, nodeEnv, 'ZELKOVA_NEW_MASTER_KEY_PROVIDER');
  const clock = options.clock ?? systemClock;
  const db = new Kysely<Database>({ dialect: options.connection.createDialect() });
  try {
    await waitForDatabase(db, clock, options.connectTimeoutMs ?? 30_000);
    const pending = await findPendingMigrations(db, withStoreContribution(options.contributions ?? []));
    if (pending.length > 0) throw pendingMigrationsError(pending);
    return await rewrapDataKeys(db, options.oldMasterKeyProvider, options.newMasterKeyProvider, options.logger);
  } finally {
    await db.destroy();
  }
}

async function waitForDatabase(db: Kysely<Database>, clock: Clock, timeoutMs: number): Promise<void> {
  const start = clock.now().getTime();
  for (;;) {
    try {
      await sql`select 1`.execute(db);
      return;
    } catch (error) {
      if (clock.now().getTime() - start + CONNECT_RETRY_MS > timeoutMs) {
        throw new ZelkovaError(
          'source_unavailable',
          `PostgreSQL is not reachable after ${Math.round(timeoutMs / 1000)} seconds. Check ZELKOVA_DATABASE_URL.`,
          { source: 'system-store', setting: 'ZELKOVA_DATABASE_URL' },
          { cause: error },
        );
      }
      await clock.sleep(CONNECT_RETRY_MS);
    }
  }
}

async function buildStore(
  db: Kysely<Database>,
  options: StoreOptions,
  clock: Clock,
  contributions: readonly StoreContribution[],
  settings: StoreSettings,
  listen: boolean,
): Promise<OpenSystemStore> {
  const out = options.out ?? standardOutput;
  const provider = options.masterKeyProvider;
  let logger: AdminLogWriter | null = null;
  const keyring = await openDataKeyring({
    db,
    provider,
    clock,
    out,
    rotationMs: settings.dataKeyRotationMs,
    logger: () => logger,
  });
  // The store of `zelkova migrate` is never closed, and the command ends soon. So it
  // starts no background check of the data key.
  if (!listen) keyring.close();
  const crypto = createCrypto(keyring, out);
  const secrets: SecretStoreInternals = createSecretStore({
    db,
    crypto,
    clock,
    cacheTtlMs: settings.secretCacheTtlMs,
    contributions,
    logger: () => logger,
  });

  let listener: Listener | null = null;
  let closed = false;
  const changeListeners = new Set<SecretChangeListener>();
  const changed = (name: string): void => {
    // The cache forgets the name first, so a listener that calls `use` reads the new value.
    secrets.forget(name);
    for (const each of [...changeListeners]) {
      try {
        each(name);
      } catch {
        // One listener must not stop the others.
      }
    }
  };
  const stop = new AbortController();

  /**
   * One probe of the key service, kept for 60 seconds, because each probe is a billed
   * call. A provider without `check`, such as `env`, has no key service to probe.
   */
  let probedAt = Number.NEGATIVE_INFINITY;
  let lastProbe: string | null = null;
  let probing: Promise<string> | null = null;
  const masterKeyCheck = async (): Promise<string> => {
    const check = provider.check?.bind(provider);
    if (check === undefined) return 'ok';
    const now = clock.now().getTime();
    if (probing === null && now - probedAt >= KEY_SERVICE_PROBE_TTL_MS) {
      probedAt = now;
      probing = Promise.resolve()
        .then(check)
        .catch(() => 'unavailable' as const)
        .then((result) => {
          lastProbe = result;
          probing = null;
          return result;
        });
    }
    // After the first probe, a slow probe does not slow `/readyz`: the check gives the
    // last result while the next probe runs. The first check waits for the first probe.
    return lastProbe ?? (await probing) ?? 'unavailable';
  };

  /**
   * Opens the listener, and tries again until it connects or the store closes.
   *
   * PostgreSQL keeps no notification for a listener that is not connected. So after a
   * loss (`again` is true), the cache forgets each value, and each change listener gets
   * the name of each stored secret. Each listener then reads its secrets again. A
   * credential swap opens no fresh instance for an unchanged value.
   */
  const startListener = async (again: boolean): Promise<void> => {
    while (!closed) {
      let started: Listener | undefined;
      // The `onLost` of this attempt starts the next attempt. This attempt then stops.
      let lost = false;
      try {
        started = await options.connection.listen(SECRETS_CHANNEL, {
          onNotify: changed,
          onLost: () => {
            lost = true;
            if (listener === started) listener = null;
            secrets.setCacheEnabled(false);
            if (closed) return;
            writeLine(out, 'store', 'warn', 'The secret listener lost its connection. The secret cache is off until it returns.');
            void startListener(true);
          },
        });
        if (closed) {
          await started.close();
          return;
        }
        let names: string[] = [];
        if (again) {
          // The listener reads the names after LISTEN starts. A later change sends a notification.
          secrets.forgetAll();
          names = (await db.selectFrom('secrets').select('name').execute()).map((row) => row.name);
          if (lost) return;
          if (closed) {
            await started.close();
            return;
          }
        }
        listener = started;
        secrets.setCacheEnabled(true);
        for (const name of names) changed(name);
        return;
      } catch {
        if (lost) return;
        await started?.close().catch(() => {});
        if (closed) return;
        writeLine(out, 'store', 'warn', 'The secret listener cannot connect. The store tries again.');
        try {
          await clock.sleep(LISTEN_RETRY_MS, stop.signal);
        } catch {
          return;
        }
      }
    }
  };
  if (listen) await startListener(false);

  return {
    db,
    crypto,
    secrets,
    transaction: (fn) => db.transaction().execute(fn),
    attachLogger(next) {
      logger = next;
    },
    onSecretChange(next) {
      changeListeners.add(next);
      return () => {
        changeListeners.delete(next);
      };
    },

    async health() {
      const checks: Record<string, string> = {};
      try {
        await sql`select 1`.execute(db);
        checks['database'] = 'ok';
      } catch (error) {
        const mapped = toStoreError(error);
        checks['database'] = mapped instanceof ZelkovaError && mapped.code === 'source_unavailable' ? 'unreachable' : 'failed';
      }
      // A key service outage does not set `ok` to false. The data keys stay in memory,
      // so the instance keeps its work, and a load balancer keeps the instance.
      checks['masterKey'] = await masterKeyCheck();
      if (listen) checks['secretNotifications'] = listener !== null ? 'ok' : 'not listening';
      return { ok: checks['database'] === 'ok', checks };
    },

    async info() {
      const last = await db
        .selectFrom('schema_migrations')
        .select(['id', 'applied_at'])
        .orderBy('applied_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      return {
        masterKeyProvider: provider.id,
        lastMigration: last === undefined ? null : { id: last.id, appliedAt: new Date(last.applied_at).toISOString() },
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      keyring.close();
      stop.abort();
      secrets.setCacheEnabled(false);
      const current = listener;
      listener = null;
      await current?.close();
      if (listen) await db.destroy();
    },
  };
}
