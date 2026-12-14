import type { ColumnType } from 'kysely';

import type { Migration, RetentionTarget } from '../store/index.js';

/** A row of the `model_settings` table of SPECS.md, section "LLM provider", part "3. Data". */
export interface ModelSettingsTable {
  name: string;
  allowed: ColumnType<boolean, boolean | undefined, boolean>;
  updated_by: string | null;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/**
 * A row of the `model_spend` table: the running totals of one run, or of one workflow or
 * account for one month. PostgreSQL returns a `numeric` value as a string.
 */
export interface ModelSpendTable {
  scope: 'account' | 'workflow' | 'run';
  target: string;
  period: string;
  cost_usd: ColumnType<string, number | string | undefined, number | string>;
  input_tokens: ColumnType<string, number | undefined, number | string>;
  output_tokens: ColumnType<string, number | undefined, number | string>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
  /** `updated_at` plus 13 months. Each update of the row moves it. */
  purge_after: ColumnType<Date, Date, Date>;
  /** The scope, the target and the period in one value, for the retention job. PostgreSQL computes it. */
  key: ColumnType<string, never, never>;
}

/** A row of the `model_budgets` table: the limit of one scope and target. PostgreSQL returns a `numeric` value as a string. */
export interface ModelBudgetsTable {
  scope: 'account' | 'workflow' | 'run';
  /** An account ID, a workflow name, or `*` for the default of the scope. */
  target: string;
  limit_usd: ColumnType<string, number, number>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/** A row of the `model_calls` table: one adapter call. It never holds a prompt or a reply. */
export interface ModelCallsTable {
  id: string;
  run_id: string | null;
  step: string | null;
  account_id: string;
  workflow: string | null;
  purpose: 'workflow' | 'chat';
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: ColumnType<number, number | undefined, number>;
  cost_usd: ColumnType<string, number | string, number | string>;
  duration_ms: number;
  error_code: string | null;
  /** The vendor's model ID of the fallback model that answered, or null (#752). */
  served_by: ColumnType<string | null, string | null | undefined, string | null>;
  /** True if a fallback model had no price, so the cost used the price of the requested model (#752). */
  cost_estimated: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: ColumnType<Date, Date | undefined, Date>;
  /** `created_at` plus 13 months. */
  purge_after: ColumnType<Date, Date, Date>;
}

declare module '../store/index.js' {
  interface Database {
    model_settings: ModelSettingsTable;
    model_budgets: ModelBudgetsTable;
    model_spend: ModelSpendTable;
    model_calls: ModelCallsTable;
  }
}

/**
 * The migrations of the LLM provider. The Application spec orders the modules as system
 * store, logger, identity, runtime and LLM provider, so each ID sorts after each runtime
 * migration.
 */
export const llmMigrations: Migration[] = [
  {
    // The allowed setting of issue #336. The migration only adds a table, so an older
    // instance runs on the new schema during a rolling restart.
    id: '202612030500_llm_model-settings',
    sql: [
      `create table model_settings (
        name        text primary key,
        allowed     boolean not null default false,
        updated_by  text references accounts(id),
        updated_at  timestamptz not null default now()
      )`,
    ],
  },
  {
    // The usage records of issue #337. The migration only adds tables, so an older
    // instance runs on the new schema during a rolling restart. The retention job reads
    // `purge_after`, and it deletes a `model_spend` row by its single-column `key`.
    id: '202612030510_llm_model-usage',
    sql: [
      `create table model_spend (
        scope          text not null check (scope in ('account','workflow','run')),
        target         text not null,
        period         text not null,
        cost_usd       numeric(14,6) not null default 0,
        input_tokens   bigint not null default 0,
        output_tokens  bigint not null default 0,
        updated_at     timestamptz not null default now(),
        purge_after    timestamptz not null,
        key            text generated always as (scope || ':' || period || ':' || target) stored,
        primary key (scope, target, period)
      )`,
      `create unique index model_spend_by_key on model_spend (key)`,
      `create index model_spend_by_purge on model_spend (purge_after)`,
      `create table model_calls (
        id                   text primary key,
        run_id               text,
        step                 text,
        account_id           text not null references accounts(id),
        workflow             text,
        purpose              text not null check (purpose in ('workflow','chat')),
        model                text not null,
        input_tokens         integer not null,
        output_tokens        integer not null,
        cached_input_tokens  integer not null default 0,
        cost_usd             numeric(14,6) not null,
        duration_ms          integer not null,
        error_code           text,
        created_at           timestamptz not null default now(),
        purge_after          timestamptz not null
      )`,
      `create index model_calls_by_run on model_calls (run_id) where run_id is not null`,
      `create index model_calls_by_purge on model_calls (purge_after)`,
    ],
  },
  {
    // The budgets of issue #481. The migration only adds a table, so an older instance
    // runs on the new schema during a rolling restart.
    id: '202612070500_llm_model-budgets',
    sql: [
      `create table model_budgets (
        scope       text not null check (scope in ('account','workflow','run')),
        target      text not null,
        limit_usd   numeric(12,2) not null check (limit_usd >= 0),
        updated_by  text not null references accounts(id),
        updated_at  timestamptz not null default now(),
        primary key (scope, target)
      )`,
    ],
  },
  {
    // The fallback model of issue #752. The migration only adds columns with a default, so
    // an older instance runs on the new schema during a rolling restart.
    id: '202612140500_llm_model-calls-served-by',
    sql: [
      `alter table model_calls add column served_by text`,
      `alter table model_calls add column cost_estimated boolean not null default false`,
    ],
  },
];

/** How long the usage records stay: 13 months, so a full year can be compared. */
export const USAGE_RETENTION_MONTHS = 13;

/** The retention targets of the LLM provider: the `model_calls` rows and the `model_spend` rows. */
export const llmRetention: RetentionTarget[] = [
  { table: 'model_calls', column: 'purge_after' },
  { table: 'model_spend', column: 'purge_after', idColumn: 'key' },
];
