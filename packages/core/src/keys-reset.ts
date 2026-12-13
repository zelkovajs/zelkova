import { Kysely, sql } from 'kysely';
import type { Transaction } from 'kysely';

import { ZelkovaError, systemClock } from './contracts/index.js';
import type { CancelReason, Clock, OutputLine, RunId } from './contracts/index.js';
import { createLogger } from './logger/index.js';
import { cancelRunRows, resolveRuntimeSettings } from './runtime/index.js';
import { assertMasterKeyProviderAllowed, checkDataKeys, decodeBlob, findPendingMigrations, loadKeyProvider, resetDataKeys } from './store/index.js';
import type { Database, LostDataKey, ProviderFor } from './store/index.js';
import { pendingMigrationsError, withStoreContribution } from './store/migrations.js';

import { moduleContributions, noCrypto } from './bootstrap.js';
import type { StoreAccess } from './bootstrap.js';
import type { Configuration, Environment } from './config.js';

/** The cancel reason of each unfinished run whose input a lost data key encrypts. */
export const KEYS_RESET_REASON = 'keys-reset' satisfies CancelReason;

export interface ResetApplicationOptions {
  config: Configuration;
  /** The connection, and the new master key: the key of the `ZELKOVA_MASTER_KEY` variables. */
  access: StoreAccess;
  /** True to change the database. Without it, the call only reports what it would change. */
  confirm: boolean;
  /**
   * Gives the key provider of a data key that a different master key wraps. The default
   * loads the package of the provider from `cwd`, and gives null for `env`.
   */
  providerFor?: ProviderFor;
  cwd?: string;
  env?: Environment;
  clock?: Clock;
  out?: OutputLine;
}

/** What `zelkova keys reset` found, and what it changed with `confirm`. */
export interface ResetReport {
  /** Each data key that no master key can unwrap. */
  lost: LostDataKey[];
  /** The unfinished runs whose input a lost data key encrypts. With `confirm`, the IDs of the cancelled runs. */
  runs: RunId[];
  /** The number of chat outbox items that a lost data key encrypts, and that no adapter acknowledged. */
  outboxItems: number;
  /** The name of each internal key that a lost data key encrypts. */
  internalKeys: string[];
  /** The ID of the new active data key, or null. */
  newDataKey: string | null;
  /** True if the call changed the database. */
  changed: boolean;
}

/**
 * The logic of `zelkova keys reset`. SPECS.md, section "System store", part "Key
 * rotation", states the rules. Without `confirm`, the call makes the checks and changes
 * nothing. With `confirm`, it cancels each unfinished run whose input is lost, marks
 * each chat outbox item that is lost as acknowledged, and then marks the lost data keys
 * in one transaction. A failure after the cancel leaves the data keys as they were, so a
 * second run continues.
 * @throws {ZelkovaError} if a check stops the command.
 */
export async function resetApplication(options: ResetApplicationOptions): Promise<ResetReport> {
  const provider = options.access.masterKeyProvider;
  const env = options.env ?? process.env;
  assertMasterKeyProviderAllowed(provider.id, env['NODE_ENV']);
  const clock = options.clock ?? systemClock;
  const out = options.out ?? (() => {});
  const cwd = options.cwd ?? process.cwd();
  const providerFor: ProviderFor =
    options.providerFor ??
    (async (id, keyRef) =>
      id === 'env'
        ? null
        : loadKeyProvider({ id, setting: 'data_keys.master_key_provider', refSetting: 'data_keys.master_key_ref', keyRef, cwd }));
  const db = new Kysely<Database>({ dialect: options.access.connection.createDialect() });
  const logger = createLogger({ store: { db, crypto: noCrypto }, clock, out });
  try {
    const pending = await findPendingMigrations(db, withStoreContribution(moduleContributions({ databaseUrl: options.access.databaseUrl })));
    if (pending.length > 0) throw pendingMigrationsError(pending);

    const runtime = resolveRuntimeSettings(options.config.values.runtime);
    const { rows: live } = await sql<{ id: string }>`
      select id from instances
      where stopped_at is null and last_seen_at > now() - ${runtime.instanceTimeoutMs} * interval '1 millisecond'
      order by id`.execute(db);
    if (live.length > 0) {
      throw new ZelkovaError(
        'conflict',
        `These instances still run: ${live.map((row) => row.id).join(', ')}. Stop each instance first. ` +
          'An instance that stopped without a shutdown stops to count after runtime.instanceTimeout. The command changed nothing.',
        { reason: 'instance_running' },
      );
    }

    const check = await checkDataKeys(db, provider, providerFor);
    const lost = new Set(check.lost.map((key) => key.id));
    const isLost = (blob: Buffer | null): boolean => blob !== null && lost.has(decodeBlob(blob)?.keyId ?? '');
    const runs = (
      await db.selectFrom('runs').selectAll().where('status', 'in', ['queued', 'running', 'waiting']).orderBy('id').execute()
    ).filter((row) => isLost(row.input_enc));
    const outbox = (await db.selectFrom('chat_outbox').select(['seq', 'item_enc']).where('acked_at', 'is', null).execute()).filter((row) =>
      isLost(row.item_enc),
    );
    const report: ResetReport = {
      lost: check.lost,
      runs: runs.map((row) => row.id as RunId),
      outboxItems: outbox.length,
      internalKeys: check.internalKeys,
      newDataKey: null,
      changed: false,
    };
    if (!options.confirm) {
      for (const key of check.kept.values()) key.fill(0);
      return report;
    }

    const store = { db, crypto: noCrypto, transaction: <T>(fn: (tx: Transaction<Database>) => Promise<T>) => db.transaction().execute(fn) };
    report.runs = await cancelRunRows(store, runs, {
      reason: KEYS_RESET_REASON,
      retentionMs: () => runtime.defaultRetentionMs,
      clock,
      out,
    });
    if (outbox.length > 0) {
      await db
        .updateTable('chat_outbox')
        .set({ acked_at: clock.now() })
        .where('seq', 'in', outbox.map((row) => row.seq))
        .where('acked_at', 'is', null)
        .execute();
    }
    const result = await resetDataKeys({
      db,
      check,
      provider,
      logger,
      clock,
      meta: { cancelledRuns: report.runs.length, outboxItems: outbox.length },
    });
    return { ...report, internalKeys: result.internalKeys, newDataKey: result.newDataKey, changed: true };
  } finally {
    await logger.close();
    await db.destroy();
  }
}
