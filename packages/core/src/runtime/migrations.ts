import { randomBytes } from 'node:crypto';

import type { ColumnType } from 'kysely';

import { MIGRATE_ACTOR, RUN_STATUSES, ZelkovaError } from '../contracts/index.js';
import type { RestrictedContextRead, RunStatus } from '../contracts/index.js';
import type { Migration, RetentionTarget, StoreContribution, SystemStore } from '../store/index.js';

/** The module name of the runtime in `schema_migrations`. */
export const RUNTIME_MODULE = 'runtime';

/** The stored secret that is the HMAC key of `runs.idempotency_hash`. */
export const IDEMPOTENCY_SECRET = 'runtime.idempotency-key';

// The core contracts own the type, because the `/v1` API returns it.
export type { RunStatus };

// The core contracts own the list, because the console reads it.
export { RUN_STATUSES };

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
  restricted_contexts: ColumnType<RestrictedContextRead[] | null, string | null | undefined, string | null>;
  active_ms: ColumnType<string, string | number | undefined, string | number>;
  created_at: ColumnType<Date, Date | undefined, never>;
  started_at: Date | null;
  finished_at: Date | null;
  purge_after: Date | null;
}

/**
 * A row of the `instances` table of SPECS.md, section "Router and runs", part "3. Data".
 * Each instance writes its own row. The sweeper reads the rows of the other instances.
 */
export interface InstancesTable {
  id: string;
  host: string;
  version: string;
  started_at: Date;
  last_seen_at: Date;
  stopped_at: Date | null;
  recovered_at: Date | null;
  running: ColumnType<number, number | undefined, number>;
  logger: ColumnType<unknown, string | null | undefined, string | null>;
}

/** Each status of a wait, in the order of the check constraint on `run_waits.status`. */
export type WaitStatus = 'open' | 'answered' | 'timed_out' | 'cancelled';

/** A row of the `run_waits` table of the core contracts. */
export interface RunWaitsTable {
  id: string;
  run_id: string;
  name: string;
  status: WaitStatus;
  question_enc: Buffer;
  answer_schema: ColumnType<object, string, string>;
  answerable_by: ColumnType<unknown, string, string>;
  default_answer_enc: Buffer | null;
  timeout_at: Date | null;
  answer_enc: Buffer | null;
  answered_by: string | null;
  answered_at: Date | null;
  delivered_at: Date | null;
  created_at: ColumnType<Date, Date | undefined, never>;
}

/** A row of the `run_unsafe_calls` table of the core contracts: a tool that must never run twice. */
export interface RunUnsafeCallsTable {
  run_id: string;
  step: string;
  tool: string;
  started_at: Date;
}

declare module '../store/index.js' {
  interface Database {
    runs: RunsTable;
    instances: InstancesTable;
    run_waits: RunWaitsTable;
    run_unsafe_calls: RunUnsafeCallsTable;
  }
}

/**
 * The migrations of the runtime. The Application spec orders the modules as system
 * store, logger, identity and runtime, so each ID sorts after each identity migration.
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
  {
    // The heartbeat and the sweeper of issue #174. The migration only adds a table, so
    // an older instance runs on the new schema during a rolling restart.
    id: '202611300300_runtime_instances',
    sql: [
      `create table instances (
        id            text primary key,
        host          text not null,
        version       text not null,
        started_at    timestamptz not null,
        last_seen_at  timestamptz not null,
        stopped_at    timestamptz,
        recovered_at  timestamptz,
        running       integer not null default 0,
        logger        jsonb
      )`,
    ],
  },
  {
    // The waits of issue #224. The migration only adds a table, so an older instance
    // runs on the new schema during a rolling restart.
    id: '202612020300_runtime_run-waits',
    sql: [
      `create table run_waits (
        id                  text primary key,
        run_id              text not null references runs(id) on delete cascade,
        name                text not null,
        status              text not null check (status in ('open','answered','timed_out','cancelled')),
        question_enc        bytea not null,
        answer_schema       jsonb not null,
        answerable_by       jsonb not null,
        default_answer_enc  bytea,
        timeout_at          timestamptz,
        answer_enc          bytea,
        answered_by         text references accounts(id),
        answered_at         timestamptz,
        delivered_at        timestamptz,
        created_at          timestamptz not null default now(),
        unique (run_id, name)
      )`,
      `create unique index run_waits_one_open on run_waits (run_id) where status = 'open'`,
      `create index run_waits_undelivered on run_waits (timeout_at)
        where delivered_at is null and status in ('open','answered')`,
    ],
  },
  {
    // The action tools of issue #229. The migration only adds a table, so an older
    // instance runs on the new schema during a rolling restart.
    id: '202612020400_runtime_run-unsafe-calls',
    sql: [
      `create table run_unsafe_calls (
        run_id      text not null references runs(id) on delete cascade,
        step        text not null,
        tool        text not null,
        started_at  timestamptz not null,
        primary key (run_id, step)
      )`,
    ],
  },
  {
    // The restricted contexts of issue #519. The migration only adds a nullable column,
    // so an older instance runs on the new schema during a rolling restart.
    id: '202612070400_runtime_restricted-contexts',
    sql: [`alter table runs add column restricted_contexts jsonb`],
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
