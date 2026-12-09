import type { KeyProvider } from '@zelkovajs/adapter-kit/contracts';
import type { Kysely, Transaction } from 'kysely';
import type { AccountId, ErrorCode } from '../contracts/index.js';

import type { Database } from './database.js';

// The interfaces in this file are copied from SPECS.md, section "System store",
// part "2. Public interface". `StoreContribution.upgrade`, `RetentionTarget.idColumn` and
// the second argument of `RetentionTarget.beforeDelete` are the additions.

export interface SystemStore {
  db: Kysely<Database>;
  transaction<T>(fn: (tx: Transaction<Database>) => Promise<T>): Promise<T>;
  crypto: Crypto;
  secrets: SecretStore;
  internalKeys: InternalKeys;
  health(): Promise<{ ok: boolean; checks: Record<string, 'ok' | string> }>;
  /** For the console's System and Secrets pages. */
  info(): Promise<{
    masterKeyProvider: string;
    /** The ID of the secret store adapter, for example `1password`. `none` for a store that a command opened without one. */
    secretStore: string;
    lastMigration: { id: string; appliedAt: string } | null;
  }>;
}

/** Binds a blob to its row, so a blob copied to another row or column fails to decrypt. */
export interface EncContext { table: string; column: string; rowId: string }

export interface Crypto {
  /** JSON-serializes the value, then encrypts it with the current data key. */
  encrypt(value: unknown, ctx: EncContext): Promise<Buffer>;
  decrypt<T = unknown>(blob: Buffer, ctx: EncContext): Promise<T>;
}

// Milestone 7 removes the kind 'internal'. The keys that Zelkova makes for itself go to InternalKeys.
export type SecretKind = 'connection' | 'model' | 'adapter';

export interface SecretInfo {
  name: string; kind: SecretKind;
  ref: string;                    // the reference in the secret store, e.g. 'op://Zelkova/crm-db/password'
  usedBy: string[];               // e.g. ['adapter:crm-db']
  updatedAt: string; updatedBy: AccountId;
  hasValue: boolean;              // this instance holds a value for the name
  lastRead: { at: string; code: ErrorCode | null } | null; // the last read on this instance; code null after a good read
}

export interface SecretStore {
  /** Stores the reference of a secret, never its value. */
  put(name: string, kind: SecretKind, ref: string, actor: AccountId): Promise<void>;
  /** The last good value, from memory. It makes no call. Never logged, never returned by any API. */
  use(name: string): Promise<string>;
  list(): Promise<SecretInfo[]>;   // never includes values
  delete(name: string, actor: AccountId): Promise<void>;
  /** Reads each reference again on every instance. Gives the names whose value changed on this instance. */
  reload(actor: AccountId): Promise<string[]>;
  /** Calls the listener with each name whose value changed on this instance. Returns a function that removes it. */
  onChange(listener: (name: string) => void): () => void;
}

/** The keys that Zelkova makes for itself. Each is 32 random bytes, encrypted with the data keys. */
export interface InternalKeys {
  /** Creates the key if it does not exist. An upgrade hook calls it. */
  create(name: string): Promise<void>;
  /** The key as base64. Throws not_found if it does not exist. */
  use(name: string): Promise<string>;
}

/**
 * The key provider of `@zelkovajs/adapter-kit/contracts`. The core keeps the `env`
 * provider, and a package gives each other provider, for example `gcp-kms`.
 */
export type MasterKeyProvider = KeyProvider;

/** What each module contributes at startup. */
export interface StoreContribution {
  module: string;                  // e.g. 'runtime'
  migrations: Migration[];
  retention?: RetentionTarget[];
  secretReferences?: () => Record<string, string[]>; // secret name -> users, e.g. { 'connection.crm-db': ['adapter:crm-db'] }
  /**
   * The upgrade hook of the module. `zelkova migrate` calls it after it applies all
   * migrations, while it holds the migrate lock. The spec names the hook but gives it
   * no field, so this field is an addition.
   */
  upgrade?: (store: SystemStore) => Promise<void>;
}

/** A table that the retention job of the store clears of expired rows. */
export interface RetentionTarget {
  table: string;
  column: 'purge_after';
  /**
   * The column that holds the ID of a row. The default is `id`. The spec names no
   * such field, so this field is an addition.
   */
  idColumn?: string;
  /**
   * Called with each batch's IDs before the batch is deleted. If it throws, the batch is kept.
   * The spec gives the hook only the IDs. The second argument is an addition: a module
   * contribution is a constant, so the hook gets the database from the job.
   */
  beforeDelete?: (ids: string[], context: RetentionHookContext) => Promise<void>;
}

/** What the retention job gives to the before-delete hook of a target. */
export interface RetentionHookContext {
  /** The database of the job. Each statement of the hook commits on its own. */
  db: Kysely<Database>;
  /** The time of the batch. The job deletes only the rows whose `purge_after` is before it. */
  now: Date;
}

/**
 * A migration. There is no down step: a fix is a new migration. The checksum comes from
 * data that a compiler does not change, so a new TypeScript target or a minifier keeps it.
 */
export type Migration = SqlMigration | CodeMigration;

/** A migration of SQL statements. The checksum is the SHA-256 of the statements. */
export interface SqlMigration {
  id: string;                      // '<yyyymmddhhmm>_<module>_<what>', sorts in apply order
  /** The statements, in apply order. The store runs them in one transaction. */
  sql: readonly string[];
}

/**
 * A migration that needs code. The checksum is the SHA-256 of `version`. Change
 * `version` when you change `up`, but never for an applied migration.
 */
export interface CodeMigration {
  id: string;                      // '<yyyymmddhhmm>_<module>_<what>', sorts in apply order
  version: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the spec types the transaction loosely, because each module has its own tables.
  up(tx: Transaction<any>): Promise<void>;
}
