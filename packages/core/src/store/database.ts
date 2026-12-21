import type { ColumnType, Transaction as KyselyTransaction } from 'kysely';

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
 * The values of the `database` secret store, and of v0.8.0. The table stays (#712). The
 * upgrade hook of the store, `SecretStore.delete`, `zelkova secrets export` and
 * `zelkova secrets purge` use it with each store.
 */
export interface SecretsTable {
  name: string;
  /**
   * `internal` marks an internal key of v0.8.0. A user row of v0.8.0 to v0.12 holds its
   * old kind, such as `model`, and a newer user row holds `null`. No code reads a user kind (#883).
   */
  kind: ColumnType<string | null, 'internal' | null | undefined, never>;
  value_enc: Buffer;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date, Date>;
  updated_by: string;
}

// The column `kind` stays in the table until a later release (#883), and no code reads it.
export interface SecretRefsTable {
  name: string;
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
