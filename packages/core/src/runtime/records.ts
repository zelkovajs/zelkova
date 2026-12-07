import { sql } from 'kysely';
import type { Selectable } from 'kysely';

import { FINISHED_STATUSES, ZelkovaError, noMetrics } from '../contracts/index.js';
import type { AccountId, Caller, Clock, ErrorCode, Metrics, Permission, RunId, RunOutcome } from '../contracts/index.js';
import type { Logger } from '../logger/index.js';
import type { EncContext, SystemStore } from '../store/index.js';

import type { RunStatus, RunsTable } from './migrations.js';

/** The channel of the `<run id>:<status>` notification after each committed status change. */
export const RUNS_CHANNEL = 'zelkova_runs_changed';

// The core contracts own the list, because the console reads it.
export { FINISHED_STATUSES };

/** The status changes of the table "Transitions" in the core contracts: from each status, the statuses it can go to. */
export const TRANSITIONS: { readonly [S in RunStatus]: readonly RunStatus[] } = {
  // The sweeper fails a queued run whose DBOS workflow ended (sweeper task 5).
  queued: ['running', 'failed', 'cancelled'],
  running: ['waiting', 'succeeded', 'failed', 'cancelled'],
  waiting: ['running', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export type RunRow = Selectable<RunsTable>;

/** What `runs.caller` holds: the `Caller` without its account ID, which has a column of its own. */
interface StoredCaller {
  accountKind: Caller['accountKind'];
  via: Caller['via'];
  grantScope?: Permission[];
}

/** A change of `runs.status`. The fields after `to` apply only to the statuses that name them. */
export interface Transition {
  id: RunId;
  from: RunStatus;
  to: RunStatus;
  /** For `succeeded`: the value that `run` returned. The record stores it encrypted. */
  result?: unknown;
  /** For `failed`. The record stores the message encrypted. */
  error?: { code: ErrorCode; step: string | null; message: string };
  /** For `cancelled`, for example 'user' or 'upgrade'. */
  cancelReason?: string;
  /**
   * For a finished status: how long the run stays after it ends. The record sets
   * `runs.purge_after`, and it gives the same time to `logger.expireRun`.
   */
  retentionMs?: number;
  /**
   * The workflow of the run, for the `conflict` entry of a caller outside the run scope.
   * In the run scope, the logger fills it.
   */
  workflow?: string;
}

/**
 * The run record: reads and the guarded status changes of SPECS.md, section "Core
 * contracts", part "Run record". The router, the run service and the executor share it.
 */
export interface RunRecords {
  read(id: RunId): Promise<RunRow | undefined>;
  /** The decrypted input of the run. */
  input(row: RunRow): Promise<unknown>;
  /** The decrypted result, or `undefined` if the run has none. */
  result(row: RunRow): Promise<unknown>;
  /** The decrypted error message, or `null` if the run has none. */
  errorMessage(row: RunRow): Promise<string | null>;
  /** The `Caller` that started the run. */
  callerOf(row: RunRow): Caller;
  /**
   * Changes the status with one `UPDATE … WHERE id = $1 AND status = <from>`. Sends the
   * notification in the same transaction, and writes a `run.state` entry after the commit.
   * For a finished status, the same transaction also calls `logger.expireRun`.
   * @throws {ZelkovaError} `internal` if the table "Transitions" does not allow the change.
   * @returns false if no row changed. The change then already happened or lost a race,
   *   and the record writes a `conflict` entry.
   */
  transition(change: Transition): Promise<boolean>;
}

export interface RunRecordsOptions {
  store: Pick<SystemStore, 'db' | 'transaction' | 'crypto'>;
  logger: Pick<Logger, 'write' | 'expireRun'>;
  clock: Clock;
  /** Receives each committed change to a finished status. The default records nothing. */
  metrics?: Pick<Metrics, 'runFinished'>;
}

export function encContext(column: 'input_enc' | 'result_enc' | 'error_message_enc', id: string): EncContext {
  return { table: 'runs', column, rowId: id };
}

export function storedCaller(caller: Caller): string {
  const stored: StoredCaller = { accountKind: caller.accountKind, via: caller.via };
  if (caller.grantScope !== undefined) stored.grantScope = [...caller.grantScope].sort();
  return JSON.stringify(stored);
}

export function createRunRecords(options: RunRecordsOptions): RunRecords {
  const { store, logger, clock } = options;
  const metrics = options.metrics ?? noMetrics;
  const { db, crypto } = store;

  return {
    read(id) {
      return db.selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirst();
    },

    input(row) {
      return crypto.decrypt(row.input_enc, encContext('input_enc', row.id));
    },

    async result(row) {
      if (row.result_enc === null) return undefined;
      return crypto.decrypt(row.result_enc, encContext('result_enc', row.id));
    },

    async errorMessage(row) {
      if (row.error_message_enc === null) return null;
      return crypto.decrypt<string>(row.error_message_enc, encContext('error_message_enc', row.id));
    },

    callerOf(row) {
      const stored = row.caller as StoredCaller;
      const caller: Caller = { accountId: row.caller_account_id as AccountId, accountKind: stored.accountKind, via: stored.via };
      if (stored.grantScope !== undefined) caller.grantScope = new Set(stored.grantScope);
      return caller;
    },

    async transition(change) {
      if (!TRANSITIONS[change.from]?.includes(change.to)) {
        throw new ZelkovaError('internal', `A run cannot change from ${change.from} to ${change.to}.`, {
          from: change.from,
          to: change.to,
        });
      }
      const now = clock.now();
      const finished = FINISHED_STATUSES.includes(change.to);
      const set: Record<string, unknown> = { status: change.to };
      if (change.from === 'queued' && change.to === 'running') set.started_at = now;
      let purgeAfter: Date | null = null;
      if (finished) {
        set.finished_at = now;
        if (change.retentionMs === undefined) {
          throw new ZelkovaError('internal', 'A change to a finished status needs the retention of the run.');
        }
        purgeAfter = new Date(now.getTime() + change.retentionMs);
        set.purge_after = purgeAfter;
      }
      if (change.to === 'succeeded' && change.result !== undefined) {
        set.result_enc = await crypto.encrypt(change.result, encContext('result_enc', change.id));
      }
      if (change.to === 'failed') {
        if (change.error === undefined) throw new ZelkovaError('internal', 'A change to failed needs the error.');
        set.error_code = change.error.code;
        set.error_step = change.error.step;
        set.error_message_enc = await crypto.encrypt(change.error.message, encContext('error_message_enc', change.id));
      }
      if (change.to === 'cancelled') set.cancel_reason = change.cancelReason ?? null;

      const updated = await store.transaction(async (tx) => {
        const row = await tx
          .updateTable('runs')
          .set(set)
          .where('id', '=', change.id)
          .where('status', '=', change.from)
          .returning(['caller_account_id', 'workflow'])
          .executeTakeFirst();
        if (row === undefined) return row;
        // A cancel also cancels the open wait of the run, in the same transaction.
        if (change.to === 'cancelled') {
          await tx.updateTable('run_waits').set({ status: 'cancelled' }).where('run_id', '=', change.id).where('status', '=', 'open').execute();
        }
        // The log entries of the run expire at the time of the run, in the same transaction.
        if (purgeAfter !== null) await logger.expireRun(tx, change.id, purgeAfter.toISOString());
        await sql`select pg_notify(${RUNS_CHANNEL}, ${`${change.id}:${change.to}`})`.execute(tx);
        return row;
      });

      if (updated === undefined) {
        logger.write({
          kind: 'conflict',
          runId: change.id,
          ...(change.workflow !== undefined ? { workflow: change.workflow } : {}),
          outcome: 'error',
          errorCode: 'conflict',
          meta: { from: change.from, to: change.to },
        });
        return false;
      }
      logger.write({
        kind: 'run.state',
        runId: change.id,
        workflow: updated.workflow,
        accountId: updated.caller_account_id as AccountId,
        name: updated.workflow,
        outcome: change.to === 'failed' ? 'error' : 'ok',
        ...(change.to === 'failed' && change.error !== undefined ? { errorCode: change.error.code } : {}),
        meta: { from: change.from, to: change.to },
      });
      if (finished) metrics.runFinished(change.to as RunOutcome);
      return true;
    },
  };
}
