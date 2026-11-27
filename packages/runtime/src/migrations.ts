import { randomBytes } from 'node:crypto';

import type { ColumnType } from 'kysely';

import { ZelkovaError } from '@zelkovajs/contracts';
import type { AccountId } from '@zelkovajs/contracts';
import type { Migration, RetentionTarget, StoreContribution, SystemStore } from '@zelkovajs/store';

/** The module name of the runtime in `schema_migrations`. */
export const RUNTIME_MODULE = 'runtime';

/** The stored secret that is the HMAC key of `runs.idempotency_hash`. */
export const IDEMPOTENCY_SECRET = 'runtime.idempotency-key';

/**
 * The actor of the changes that `zelkova migrate` makes. No account exists at the first
 * migrate, so the actor is a fixed ID that no account row has. Identity uses the same ID.
 */
const MIGRATE_ACTOR = 'acc_00000000000000000000000000' as AccountId;

export type RunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';

/** Each run status, in the order of the check constraint on `runs.status`. */
export const RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'];

/** A row of the `runs` table of the core contracts. */
export interface RunsTable {
  id: string;
  workflow: string;
  workflow_version: number;
  status: RunStatus;
  trigger: 'api' | 'mcp' | 'chat' | 'schedule';
  caller_account_id: string;
  caller: ColumnType<unknown, string, string>;
  idempotency_key: string | null;
  idempotency_hash: Buffer | null;
  thread: ColumnType<unknown, string | null, string | null>;
  input_enc: Buffer;
  result_enc: Buffer | null;
  error_code: string | null;
  error_step: string | null;
  error_message_enc: Buffer | null;
  cancel_reason: string | null;
  restricted_models: string[] | null;
  active_ms: ColumnType<string, string | number | undefined, string | number>;
  created_at: ColumnType<Date, Date | undefined, never>;
  started_at: Date | null;
  finished_at: Date | null;
  purge_after: Date | null;
}

declare module '@zelkovajs/store' {
  interface Database {
    runs: RunsTable;
  }
}

/**
 * The migrations of the runtime. The Application spec orders the modules as system
 * store, logger, identity and runtime, so each ID sorts after each identity migration.
 * `run_waits` and `run_unsafe_calls` arrive in milestone 2, and `instances` in milestone 6.
 */
export const runtimeMigrations: Migration[] = [
  {
    id: '202611260300_runtime_runs',
    sql: [
      `create table runs (
        id                 text primary key,
        workflow           text not null,
        workflow_version   integer not null,
        status             text not null check (status in
                             ('queued','running','waiting','succeeded','failed','cancelled')),
        trigger            text not null check (trigger in ('api','mcp','chat','schedule')),
        caller_account_id  text not null references accounts(id),
        caller             jsonb not null,
        idempotency_key    text,
        idempotency_hash   bytea,
        thread             jsonb,
        input_enc          bytea not null,
        result_enc         bytea,
        error_code         text,
        error_step         text,
        error_message_enc  bytea,
        cancel_reason      text,
        restricted_models  text[],
        active_ms          bigint not null default 0,
        created_at         timestamptz not null default now(),
        started_at         timestamptz,
        finished_at        timestamptz,
        purge_after        timestamptz
      )`,
      `create unique index runs_idempotency on runs (caller_account_id, idempotency_key)
        where idempotency_key is not null`,
      `create index runs_unfinished on runs (status, id) where status in ('queued','running','waiting')`,
      `create index runs_by_caller on runs (caller_account_id, id desc)`,
      `create index runs_by_workflow on runs (workflow, id desc)`,
    ],
  },
];

/**
 * The upgrade hook of the runtime. On the first `zelkova migrate`, it creates the stored
 * secret `runtime.idempotency-key`: kind `internal`, 32 random bytes. Each later migrate
 * keeps the secret, because a new key makes each stored hash useless.
 */
export async function createIdempotencySecret(store: Pick<SystemStore, 'secrets'>): Promise<void> {
  try {
    await store.secrets.use(IDEMPOTENCY_SECRET);
    return;
  } catch (error) {
    if (!(error instanceof ZelkovaError && error.code === 'not_found')) throw error;
  }
  await store.secrets.put(IDEMPOTENCY_SECRET, 'internal', randomBytes(32).toString('base64'), MIGRATE_ACTOR);
}

/**
 * The retention target for `runs`. The retention job is the only thing that deletes a
 * run. The waits and the unsafe-call records of a run go by `on delete cascade`.
 */
export const RUNS_RETENTION: RetentionTarget = { table: 'runs', column: 'purge_after' };

/**
 * The contribution of the runtime to the system store. Its `runs` target has no
 * before-delete hook, because no DBOS state exists without the DBOS executor.
 * `dbosRuntimeContribution` adds the hook that deletes the DBOS workflow of each run.
 */
export const runtimeContribution: StoreContribution = {
  module: RUNTIME_MODULE,
  migrations: runtimeMigrations,
  retention: [RUNS_RETENTION],
  // The router uses the key for the life of the deployment, so nobody can delete it.
  secretReferences: () => ({ [IDEMPOTENCY_SECRET]: [RUNTIME_MODULE] }),
  upgrade: createIdempotencySecret,
};
