import type { ColumnType, Generated } from 'kysely';

import type { Migration, RetentionTarget } from '../store/index.js';

/** A row of the `schedules` table of SPECS.md, section "Scheduled tasks", part "3. Data". */
export interface SchedulesTable {
  id: string;
  name: string;
  workflow: string;
  input_enc: Buffer;
  cron: string | null;
  timezone: string;
  run_at: Date | null;
  run_as: string;
  missed: 'skip' | 'catch-up';
  overlap: 'skip' | 'queue' | 'parallel';
  enabled: boolean;
  paused_reason: 'account-suspended' | null;
  next_due_at: Date | null;
  last_run_id: string | null;
  /** The due time that waits for the previous run, for `overlap: 'queue'`. An addition to the spec. */
  queued_due_at: Date | null;
  /** Milestone 7: the module that keeps the record, or null for a record of a person. */
  managed_by: ColumnType<'browser' | null, 'browser' | null | undefined, 'browser' | null>;
  created_by: string;
  updated_by: string;
  created_at: ColumnType<Date, Date | undefined, Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/** A row of the `schedule_firings` table. `seq` and `purge_after` are additions for the retention job. */
export interface ScheduleFiringsTable {
  seq: Generated<string>;
  schedule_id: string;
  due_at: Date;
  outcome: 'started' | 'skipped-missed' | 'skipped-overlap' | 'failed';
  run_id: string | null;
  error_code: string | null;
  created_at: Date;
  purge_after: Date;
}

declare module '../store/index.js' {
  interface Database {
    schedules: SchedulesTable;
    schedule_firings: ScheduleFiringsTable;
  }
}

/** The migrations of the scheduler. The scheduler comes after the chat session manager, so each ID sorts after each chat migration. */
export const schedulerMigrations: Migration[] = [
  {
    // The migration only adds tables, so an older instance runs on the new schema.
    id: '202612050700_scheduler_schedules',
    sql: [
      `create table schedules (
        id             text primary key,
        name           text not null unique,
        workflow       text not null,
        input_enc      bytea not null,
        cron           text,
        timezone       text not null default 'UTC',
        run_at         timestamptz,
        run_as         text not null references accounts(id),
        missed         text not null check (missed in ('skip','catch-up')),
        overlap        text not null check (overlap in ('skip','queue','parallel')),
        enabled        boolean not null,
        paused_reason  text,
        next_due_at    timestamptz,
        last_run_id    text,
        queued_due_at  timestamptz,
        created_by     text not null references accounts(id),
        updated_by     text not null references accounts(id),
        created_at     timestamptz not null default now(),
        updated_at     timestamptz not null default now(),
        check ((cron is not null) <> (run_at is not null))
      )`,
      `create index schedules_due on schedules (next_due_at) where enabled`,
      `create index schedules_by_run_as on schedules (run_as)`,
      `create table schedule_firings (
        seq          bigserial unique,
        schedule_id  text not null references schedules(id) on delete cascade,
        due_at       timestamptz not null,
        outcome      text not null check (outcome in ('started','skipped-missed','skipped-overlap','failed')),
        run_id       text,
        error_code   text,
        created_at   timestamptz not null default now(),
        purge_after  timestamptz not null,
        primary key (schedule_id, due_at)
      )`,
      `create index schedule_firings_pending on schedule_firings (created_at) where outcome = 'started' and run_id is null`,
      `create index schedule_firings_by_purge on schedule_firings (purge_after)`,
    ],
  },
  {
    // A nullable column only, so an older instance runs on the new schema.
    id: '202612100700_scheduler_managed-by',
    sql: [`alter table schedules add column managed_by text check (managed_by in ('browser'))`],
  },
];

/** The retention target of the scheduler: each firing after `scheduler.historyRetention`. */
export const schedulerRetention: RetentionTarget[] = [{ table: 'schedule_firings', column: 'purge_after', idColumn: 'seq' }];
