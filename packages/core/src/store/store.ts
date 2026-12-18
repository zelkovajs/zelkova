import { randomUUID } from 'node:crypto';

import type { SecretStoreAdapter } from '@zelkovajs/adapter-kit/contracts';
import { Kysely, sql } from 'kysely';

import { ZelkovaError, standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { Clock, OutputLine, SecretStoreView } from '../contracts/index.js';

import { toStoreError } from './connection.js';
import type { Listener, StoreConnection } from './connection.js';
import { createCrypto } from './crypto.js';
import type { Database } from './database.js';
import { openDataKeyring, rewrapDataKeys } from './data-keys.js';
import { DATABASE_SECRET_STORE, databaseSecretStore } from './database-secret-store.js';
import type { RewrapResult } from './data-keys.js';
import { createInternalKeys } from './internal-keys.js';
import { exportLegacySecrets, purgeLegacySecrets } from './legacy-secrets.js';
import { applyMigrations, findPendingMigrations, pendingMigrationsError, withStoreContribution } from './migrations.js';
import type { ApplyResult } from './migrations.js';
import type { SecretStoreChoice } from './secret-store.js';
import { SECRETS_CHANNEL, createSecretStore } from './secrets.js';
import type { AdminLogWriter, SecretStoreInternals } from './secrets.js';
import { assertMasterKeyProviderAllowed, resolveStoreSettings } from './settings.js';
import type { StoreSettings, StoreSettingsInput } from './settings.js';
import type { MasterKeyProvider, StoreContribution, SystemStore } from './types.js';

export interface StoreOptions {
  connection: StoreConnection;
  masterKeyProvider: MasterKeyProvider;
  /**
   * The secret store adapter, or `database` for the `database` store. The store makes
   * that store after it unwraps the data keys. Only an instance gives it. Without it,
   * the store reads no secret value, and `put` and `reload` fail. `zelkova migrate` and
   * the other commands read no user credential, so they give none.
   */
  secretStore?: SecretStoreChoice;
  /** The ID of the instance. A reload sends it to the other instances. The default is a random ID. */
  instanceId?: string;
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
  /** Gives the store the logger for the admin entries of `secrets.put`, `secrets.delete` and `secrets.reload`. */
  attachLogger(logger: AdminLogWriter): void;
  /**
   * The same as `secrets.onChange`: calls the listener with the name of each secret
   * whose value changed on this instance. Returns a function that removes the listener.
   */
  onSecretChange(listener: SecretChangeListener): () => void;
  /** The ID of the secret store adapter and `status()` of it, for `GET /v1/admin/secrets`. It makes no call. */
  secretStoreStatus(): SecretStoreStatus;
  /** Stops the listener and ends the connection pool. */
  close(): Promise<void>;
}

/** The ID of the secret store adapter and the result of its last call. The core contracts own the shape. */
export type SecretStoreStatus = SecretStoreView;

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
 * 5. With a secret store adapter, starts the listener of `zelkova_secrets` and reads
 *    each secret. A failed read does not stop the store.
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
  /** Runs once if a different session holds the lock `zelkova.migrate`, before the command waits for it. */
  onLockWait?: () => void;
  /** Records the application migrations up to this ID as applied, as `applyMigrations` states. No upgrade hook runs. */
  baseline?: string;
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
    }, options.onLockWait, options.baseline !== undefined ? { baseline: options.baseline } : {});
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

export interface ExportSecretsOptions extends StoreOptions {
  /** The logger for the `secrets.export` admin entry. */
  logger: AdminLogWriter;
  /** The path of the new file. */
  file: string;
}

/**
 * The logic of `zelkova secrets export`, for a move of the values of the table `secrets`
 * to a different store. It opens the store as `zelkova migrate` does, so it runs before
 * or after the migrations of milestone 7. `exportLegacySecrets` states what it writes.
 * @returns the names of the exported secrets, and the names of the skipped lost values.
 */
export async function exportStoredSecrets(options: ExportSecretsOptions): Promise<{ names: string[]; skipped: string[] }> {
  assertMasterKeyProviderAllowed(options.masterKeyProvider.id, 'nodeEnv' in options ? options.nodeEnv : process.env['NODE_ENV']);
  const settings = resolveStoreSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const db = new Kysely<Database>({ dialect: options.connection.createDialect() });
  try {
    await waitForDatabase(db, clock, options.connectTimeoutMs ?? 30_000);
    const store = await buildStore(db, options, clock, withStoreContribution(options.contributions ?? []), settings, false);
    return await exportLegacySecrets({ db, crypto: store.crypto, logger: options.logger, file: options.file });
  } finally {
    await db.destroy();
  }
}

export interface PurgeSecretsOptions {
  connection: StoreConnection;
  /** The logger for the `secrets.purge` admin entry. The entry commits with the delete. */
  logger: AdminLogWriter;
  /** True to delete also a secret with no reference in `secret_refs`. */
  force?: boolean;
  clock?: Clock;
  /** How long the command waits for PostgreSQL. The default is 30 seconds. */
  connectTimeoutMs?: number;
}

/**
 * The logic of `zelkova secrets purge`, after a move to a different store. It deletes the
 * user credentials from the table `secrets`. `purgeLegacySecrets` states the rules. The
 * command reads no value, so it needs no master key.
 * @returns the names of the deleted secrets.
 */
export async function purgeStoredSecrets(options: PurgeSecretsOptions): Promise<string[]> {
  const clock = options.clock ?? systemClock;
  const db = new Kysely<Database>({ dialect: options.connection.createDialect() });
  try {
    await waitForDatabase(db, clock, options.connectTimeoutMs ?? 30_000);
    return await purgeLegacySecrets({ db, logger: options.logger, ...(options.force !== undefined ? { force: options.force } : {}) });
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
  // Only an instance reads secrets. The store of a command gets no adapter.
  const choice = listen ? options.secretStore : undefined;
  const adapter: SecretStoreAdapter | undefined =
    choice === DATABASE_SECRET_STORE ? databaseSecretStore(db, crypto, () => clock.now()) : choice;
  const secrets: SecretStoreInternals = createSecretStore({
    db,
    adapter,
    clock,
    checkIntervalMs: settings.secretCheckIntervalMs,
    instanceId: options.instanceId ?? randomUUID(),
    contributions,
    logger: () => logger,
    out,
  });

  let listener: Listener | null = null;
  let closed = false;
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
   * loss (`again` is true), the store reads every reference again. The change listeners
   * get only the names whose value changed.
   */
  const startListener = async (again: boolean): Promise<void> => {
    while (!closed) {
      let started: Listener | undefined;
      // The `onLost` of this attempt starts the next attempt. This attempt then stops.
      let lost = false;
      try {
        started = await options.connection.listen(SECRETS_CHANNEL, {
          onNotify: (payload) => secrets.notified(payload),
          onLost: () => {
            lost = true;
            if (listener === started) listener = null;
            if (closed) return;
            writeLine(out, 'store', 'warn', 'The secret listener lost its connection. The store reads each secret again when it returns.');
            void startListener(true);
          },
        });
        if (closed) {
          await started.close();
          return;
        }
        listener = started;
        // The read starts after LISTEN, so a later change sends a notification.
        if (again) void secrets.readAll();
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
  if (listen) {
    await startListener(false);
    // Startup step 4: the listener runs first, so the store loses no change between the two.
    await secrets.start();
  }

  return {
    db,
    crypto,
    secrets,
    internalKeys: createInternalKeys(db, crypto),
    transaction: (fn) => db.transaction().execute(fn),
    attachLogger(next) {
      logger = next;
    },
    onSecretChange: (next) => secrets.onChange(next),
    secretStoreStatus: () => ({ id: adapter?.id ?? 'none', ...(adapter?.status() ?? { state: 'unknown', code: null, at: null }) }),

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
      // The result of the last call of the adapter. The check makes no call, because each
      // call counts against the rate limits of the secret store. It does not set `ok` to false.
      if (adapter !== undefined) checks['secretStore'] = adapter.status().state;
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
        secretStore: adapter?.id ?? 'none',
        lastMigration: last === undefined ? null : { id: last.id, appliedAt: new Date(last.applied_at).toISOString() },
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      keyring.close();
      stop.abort();
      secrets.close();
      const current = listener;
      listener = null;
      await current?.close();
      if (listen) await db.destroy();
    },
  };
}
