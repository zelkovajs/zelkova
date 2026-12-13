import { sql } from 'kysely';
import type { ColumnType } from 'kysely';

import type { Migration, RetentionHookContext, RetentionTarget, StoreContribution } from '../store/index.js';

/** The module name of the logger in `schema_migrations`. */
export const LOGGER_MODULE = 'logger';

/** A row of the `logs` table of the core contracts. */
export interface LogsTable {
  id: string;
  at: ColumnType<Date, Date, never>;
  kind: string;
  request_id: string | null;
  run_id: string | null;
  /** Milestone 5. An entry from before milestone 5 has `null`. */
  workflow: ColumnType<string | null, string | null | undefined, never>;
  account_id: string | null;
  name: string | null;
  outcome: 'ok' | 'error';
  error_code: string | null;
  duration_ms: number | null;
  usage: ColumnType<
    { inputTokens: number; outputTokens: number; costUsd: number } | null,
    string | null,
    string | null
  >;
  meta: ColumnType<Record<string, string | number | boolean> | null, string | null, string | null>;
  data_enc: Buffer | null;
  purge_after: ColumnType<Date | null, Date | null, Date | null>;
}

/** A row of `log_run_expiry`: the time after which the retention job deletes the entries of a run. */
export interface LogRunExpiryTable {
  run_id: string;
  purge_after: ColumnType<Date, Date, Date>;
}

declare module '../store/index.js' {
  interface Database {
    logs: LogsTable;
    log_run_expiry: LogRunExpiryTable;
  }
}

/**
 * The migrations of the logger. The Application spec orders the modules as system
 * store, logger, identity and runtime, so each ID sorts after each store migration.
 */
export const loggerMigrations: Migration[] = [
  {
    id: '202611260100_logger_logs',
    sql: [
      `create table logs (
        id           text primary key,
        at           timestamptz not null,
        kind         text not null,
        request_id   text,
        run_id       text,
        account_id   text,
        name         text,
        outcome      text not null check (outcome in ('ok','error')),
        error_code   text,
        duration_ms  integer,
        usage        jsonb,
        meta         jsonb,
        data_enc     bytea,
        purge_after  timestamptz
      )`,
      `create index logs_by_run on logs (run_id, at) where run_id is not null`,
      `create index logs_by_account on logs (account_id, at)`,
      `create index logs_by_kind on logs (kind, at)`,
    ],
  },
  {
    id: '202611270110_logger_run-expiry',
    sql: [
      `create table log_run_expiry (
        run_id       text primary key,
        purge_after  timestamptz not null
      )`,
      `create index log_run_expiry_by_purge on log_run_expiry (purge_after)`,
      `create index logs_by_purge on logs (purge_after) where purge_after is not null`,
    ],
  },
  {
    // Milestone 5: the workflow filter of `Logger.query`.
    id: '202612070100_logger_workflow',
    sql: [
      `alter table logs add column workflow text`,
      `create index logs_by_workflow on logs (workflow, at) where workflow is not null`,
    ],
  },
];

/**
 * Deletes the entries of each run in the batch whose `log_run_expiry` time has passed.
 * The job then deletes the `log_run_expiry` rows of the batch. The statement checks the
 * time again, so a run that got a later time with `expireRun` keeps its entries.
 *
 * The job deletes the rows after this hook, so a failure between the two leaves no
 * entry without its row. The next run calls the hook again for the same runs.
 */
export async function deleteExpiredRunEntries(runIds: string[], { db, now }: RetentionHookContext): Promise<void> {
  if (runIds.length === 0) return;
  await sql`
    delete from logs
    where run_id in (
      select run_id from log_run_expiry
      where run_id in (${sql.join(runIds)}) and purge_after < ${now}
    )
  `.execute(db);
}

/**
 * The two retention rules of the logger. The first deletes each entry whose
 * `purge_after` has passed. An entry of a run has no `purge_after`, so the second
 * rule deletes it by its run ID. An entry that the logger flushes after `expireRun`
 * also goes.
 */
export const loggerRetention: RetentionTarget[] = [
  { table: 'logs', column: 'purge_after' },
  { table: 'log_run_expiry', column: 'purge_after', idColumn: 'run_id', beforeDelete: deleteExpiredRunEntries },
];

/** The contribution of the logger to the system store: its migrations and its retention rules. */
export const loggerContribution: StoreContribution = {
  module: LOGGER_MODULE,
  migrations: loggerMigrations,
  retention: loggerRetention,
};
