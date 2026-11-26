import { sql } from 'kysely';
import type { ColumnType } from 'kysely';

import type { Migration, StoreContribution } from '@zelkovajs/store';

/** The module name of the logger in `schema_migrations`. */
export const LOGGER_MODULE = 'logger';

/** A row of the `logs` table of the core contracts. */
export interface LogsTable {
  id: string;
  at: ColumnType<Date, Date, never>;
  kind: string;
  request_id: string | null;
  run_id: string | null;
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

declare module '@zelkovajs/store' {
  interface Database {
    logs: LogsTable;
  }
}

/**
 * The migrations of the logger. The Application spec orders the modules as system
 * store, logger, identity and runtime, so each ID sorts after each store migration.
 */
export const loggerMigrations: Migration[] = [
  {
    id: '202611260100_logger_logs',
    async up(tx) {
      await sql`create table logs (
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
      )`.execute(tx);
      await sql`create index logs_by_run on logs (run_id, at) where run_id is not null`.execute(tx);
      await sql`create index logs_by_account on logs (account_id, at)`.execute(tx);
      await sql`create index logs_by_kind on logs (kind, at)`.execute(tx);
    },
  },
];

/**
 * The contribution of the logger to the system store. The retention rules and
 * `log_run_expiry` belong to a later milestone, so this version adds no retention target.
 */
export const loggerContribution: StoreContribution = { module: LOGGER_MODULE, migrations: loggerMigrations };
