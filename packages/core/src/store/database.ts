import type { ColumnType, Transaction as KyselyTransaction } from 'kysely';

import type { SecretKind } from './types.js';

/** A column that PostgreSQL fills with a default on insert, and that no update changes. */
type CreatedAt = ColumnType<Date, Date | undefined, never>;

export interface SchemaMigrationsTable {
  id: string;
  module: string;
  checksum: string;
  applied_at: CreatedAt;
}

export interface DataKeysTable {
  id: string;
  wrapped_key: Buffer;
  master_key_provider: string;
  master_key_ref: string;
  created_at: CreatedAt;
  retired_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

export interface SecretsTable {
  name: string;
  kind: SecretKind;
  value_enc: Buffer;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date, Date>;
  updated_by: string;
}

/**
 * The tables of the system store. Each other module adds its own tables to this
 * interface through declaration merging:
 *
 *     declare module '../store/index.js' {
 *       interface Database { logs: LogsTable }
 *     }
 */
export interface Database {
  schema_migrations: SchemaMigrationsTable;
  data_keys: DataKeysTable;
  secrets: SecretsTable;
}

/** A transaction on the system store. */
export type Transaction<DB = Database> = KyselyTransaction<DB>;
