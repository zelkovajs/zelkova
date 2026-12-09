import type { ColumnType } from 'kysely';

import type { Migration, RetentionTarget } from '../store/index.js';

/** A row of the `chat_sessions` table of SPECS.md, section "Chat session manager", part "3. Data". */
export interface ChatSessionsTable {
  id: string;
  thread_key: string;
  account_id: string;
  state: 'collecting' | 'confirming';
  workflow: string | null;
  input_enc: Buffer | null;
  messages_enc: Buffer;
  turns: ColumnType<number, number | undefined, number>;
  expires_at: Date;
  created_at: ColumnType<Date, Date | undefined, Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
  /** Equal to `expires_at`. PostgreSQL computes it for the retention job. */
  purge_after: ColumnType<Date, never, never>;
  /** For an answer that waits for a yes: the run and its wait. `input_enc` then holds the answer. */
  run_id: string | null;
  wait_id: string | null;
}

/** A row of the `chat_runs` table: the thread that a run started from. */
export interface ChatRunsTable {
  run_id: string;
  thread_key: string;
  adapter_id: string | null;
  thread: string;
  created_at: ColumnType<Date, Date | undefined, Date>;
  /** The time that the relays saw the end of the run. `null` while the run is not finished. */
  finished_at: Date | null;
  /** One day after `finished_at`, for the retention job. */
  purge_after: Date | null;
}

/** A row of the `chat_outbox` table: an item that an adapter posts to a thread, or a notice to one person. */
export interface ChatOutboxTable {
  /** The cursor. PostgreSQL returns a `bigint` as a string. */
  seq: ColumnType<string, never, never>;
  adapter_id: string;
  /** `null` for a notice. */
  thread: string | null;
  /** `null` for a notice. */
  run_id: string | null;
  /** For example `wait:wait_01J...`, `succeeded`, or `notice:<key>` for a notice. */
  event: string;
  /** The encrypted `OutboxItem` without its `id`. */
  item_enc: Buffer;
  acked_at: Date | null;
  created_at: ColumnType<Date, Date | undefined, never>;
  /** Seven days after `created_at`, for the retention job. An item without an ack expires too. */
  purge_after: Date;
}

declare module '../store/index.js' {
  interface Database {
    chat_sessions: ChatSessionsTable;
    chat_runs: ChatRunsTable;
    chat_outbox: ChatOutboxTable;
  }
}

/**
 * The migrations of the chat session manager. The Application spec puts the module
 * after the LLM provider, so each ID sorts after each LLM migration.
 */
export const chatMigrations: Migration[] = [
  {
    // The migration only adds tables, so an older instance runs on the new schema during
    // a rolling restart. The retention job reads `purge_after`, so an expired session goes at once.
    id: '202612050600_chat_sessions',
    sql: [
      `create table chat_sessions (
        id             text primary key,
        thread_key     text not null,
        account_id     text not null references accounts(id),
        state          text not null check (state in ('collecting','confirming')),
        workflow       text,
        input_enc      bytea,
        messages_enc   bytea not null,
        turns          integer not null default 0,
        expires_at     timestamptz not null,
        created_at     timestamptz not null default now(),
        updated_at     timestamptz not null default now(),
        purge_after    timestamptz generated always as (expires_at) stored,
        unique (thread_key, account_id)
      )`,
      `create index chat_sessions_by_purge on chat_sessions (purge_after)`,
      `create table chat_runs (
        run_id      text primary key,
        thread_key  text not null,
        adapter_id  text,
        thread      text not null,
        created_at  timestamptz not null default now()
      )`,
      `create index chat_runs_by_thread on chat_runs (thread_key)`,
    ],
  },
  {
    // The relays and the answer flow of issue #396. The migration only adds columns with
    // no default and a table, so an older instance runs on the new schema.
    id: '202612050610_chat_outbox',
    sql: [
      `alter table chat_sessions add column run_id text, add column wait_id text`,
      `alter table chat_runs add column finished_at timestamptz, add column purge_after timestamptz`,
      `create index chat_runs_unfinished on chat_runs (run_id) where finished_at is null`,
      `create index chat_runs_by_purge on chat_runs (purge_after)`,
      `create table chat_outbox (
        seq         bigserial primary key,
        adapter_id  text not null,
        thread      text not null,
        run_id      text not null,
        event       text not null,
        item_enc    bytea not null,
        acked_at    timestamptz,
        created_at  timestamptz not null default now(),
        purge_after timestamptz not null,
        unique (run_id, event)
      )`,
      `create index chat_outbox_pending on chat_outbox (adapter_id, seq) where acked_at is null`,
      `create index chat_outbox_by_purge on chat_outbox (purge_after)`,
    ],
  },
  {
    // The notices of milestone 7 (#415): a notice has no thread and no run. The migration
    // only drops two `not null` rules, so an older instance still writes its run rows during
    // a rolling restart. An older instance cannot decrypt a notice row, so its outbox read
    // fails with `internal`, and the adapter kit tries again on a new instance.
    id: '202612100600_chat_outbox-notices',
    sql: [
      `alter table chat_outbox alter column thread drop not null, alter column run_id drop not null`,
      `create unique index chat_outbox_one_notice on chat_outbox (adapter_id, event) where run_id is null`,
    ],
  },
];

/**
 * The retention targets of the chat session manager: each expired session, each
 * `chat_runs` row a day after its run finished, and each outbox item after 7 days.
 */
export const chatRetention: RetentionTarget[] = [
  { table: 'chat_sessions', column: 'purge_after' },
  { table: 'chat_runs', column: 'purge_after', idColumn: 'run_id' },
  { table: 'chat_outbox', column: 'purge_after', idColumn: 'seq' },
];
