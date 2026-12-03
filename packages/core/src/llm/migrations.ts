import type { ColumnType } from 'kysely';

import type { Migration } from '../store/index.js';

/** A row of the `model_settings` table of SPECS.md, section "LLM provider", part "3. Data". */
export interface ModelSettingsTable {
  name: string;
  allowed: ColumnType<boolean, boolean | undefined, boolean>;
  updated_by: string | null;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

declare module '../store/index.js' {
  interface Database {
    model_settings: ModelSettingsTable;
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
];
