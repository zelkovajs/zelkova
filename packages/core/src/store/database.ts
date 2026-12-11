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
  /** Set when `zelkova keys reset` marks the data key lost. Nobody can unwrap it again. */
  lost_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

/**
 * The table of the database secret store of v0.8.0. Milestone 7 stops all use of it,
 * except the upgrade hook of the store, `zelkova secrets export` and `zelkova secrets purge`.
 * The release after milestone 7 drops it.
 */
export interface SecretsTable {
  name: string;
  kind: SecretKind | 'internal';
  value_enc: Buffer;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date, Date>;
  updated_by: string;
}

export interface SecretRefsTable {
  name: string;
  kind: SecretKind;
  /** The reference in the secret store, never a value. */
  ref: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date, Date>;
  updated_by: string;
}

export interface InternalKeysTable {
  name: string;
  /** 32 random bytes as base64, encrypted with the data keys. */
  key_enc: Buffer;
  created_at: CreatedAt;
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
  secret_refs: SecretRefsTable;
  internal_keys: InternalKeysTable;
}

/** A transaction on the system store. */
export type Transaction<DB = Database> = KyselyTransaction<DB>;
