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
}

/** A row of the `chat_runs` table: the thread that a run started from. */
export interface ChatRunsTable {
  run_id: string;
  thread_key: string;
  adapter_id: string | null;
  thread: string;
  created_at: ColumnType<Date, Date | undefined, Date>;
}

declare module '../store/index.js' {
  interface Database {
    chat_sessions: ChatSessionsTable;
    chat_runs: ChatRunsTable;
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
];

/** The retention targets of the chat session manager: each expired session. */
export const chatRetention: RetentionTarget[] = [{ table: 'chat_sessions', column: 'purge_after' }];
