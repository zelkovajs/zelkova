import type { ColumnType } from 'kysely';

import type { Migration, RetentionTarget } from '../store/index.js';

/** A row of the `browser_connections` table. */
export interface BrowserConnectionsTable {
  name: string;
  adapter: string;
  origins: string[];
  login_url: string;
  owner_id: string | null;
  status: 'needs-login' | 'active' | 'expired';
  expired_at: Date | null;
  in_use: ColumnType<boolean, boolean | undefined, boolean>;
  check_cron: string | null;
  check_timezone: string | null;
  last_check_at: Date | null;
  last_check_ok: boolean | null;
  session_enc: Buffer | null;
  /** PostgreSQL gives a `bigint` as a string. */
  session_version: ColumnType<string, number | undefined, number>;
  session_updated_at: Date | null;
  session_updated_by: string | null;
  /** The person of the last login. The write-back of a run keeps it. */
  session_login_by: string | null;
  /**
   * The `session_version` that still holds the login of `session_login_by`. An instance
   * of an older release does not write it, so its write makes the two versions differ.
   */
  session_login_version: ColumnType<string | null, number | null | undefined, number | null>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

export interface BrowserLeasesTable {
  id: string;
  connection: string;
  purpose: 'operation' | 'check' | 'login-view';
  instance_id: string;
  run_id: string | null;
  account_id: string | null;
  expires_at: Date;
  created_at: ColumnType<Date, Date | undefined, never>;
}

/**
 * The single-use row of each session file key (#887). The upload code mode used it too,
 * until #912 removed that mode. A later release can rename the table.
 */
export interface BrowserUploadCodesTable {
  code_hash: Buffer;
  connection: string;
  created_by: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: ColumnType<Date, Date | undefined, never>;
  purge_after: Date;
}

/** The private key of a session file (#887), bound to its upload code row. */
export interface BrowserUploadKeysTable {
  code_hash: Buffer;
  /** The PKCS #8 DER of the X25519 private key as base64url, encrypted with the data keys. */
  private_key_enc: Buffer;
  /** The expiry of the code. The retention job deletes the key at its next run after it. */
  purge_after: Date;
}

declare module '../store/index.js' {
  interface Database {
    browser_connections: BrowserConnectionsTable;
    browser_leases: BrowserLeasesTable;
    browser_upload_codes: BrowserUploadCodesTable;
    browser_upload_keys: BrowserUploadKeysTable;
  }
}

/** The migrations of the browser module. The browser module comes last, so each ID sorts after each other migration. */
export const browserMigrations: Migration[] = [
  {
    // The migration only adds tables, so an older instance runs on the new schema.
    id: '202612100100_browser_connections',
    sql: [
      `create table browser_connections (
        name                text primary key,
        adapter             text not null,
        origins             text[] not null,
        login_url           text not null,
        owner_id            text references accounts(id),
        status              text not null check (status in ('needs-login','active','expired')),
        expired_at          timestamptz,
        in_use              boolean not null default true,
        check_cron          text,
        check_timezone      text,
        last_check_at       timestamptz,
        last_check_ok       boolean,
        session_enc         bytea,
        session_version     bigint not null default 0,
        session_updated_at  timestamptz,
        session_updated_by  text references accounts(id),
        updated_at          timestamptz not null default now(),
        check ((check_cron is null) = (check_timezone is null))
      )`,
      `create table browser_leases (
        id           text primary key,
        connection   text not null references browser_connections(name) on delete cascade,
        purpose      text not null check (purpose in ('operation','check','login-view')),
        instance_id  text not null,
        run_id       text,
        account_id   text references accounts(id),
        expires_at   timestamptz not null,
        created_at   timestamptz not null default now()
      )`,
      `create index browser_leases_by_connection on browser_leases (connection, expires_at)`,
      `create unique index browser_leases_one_view on browser_leases (connection) where purpose = 'login-view'`,
      `create table browser_upload_codes (
        code_hash    bytea primary key,
        connection   text not null references browser_connections(name) on delete cascade,
        created_by   text not null references accounts(id),
        expires_at   timestamptz not null,
        used_at      timestamptz,
        created_at   timestamptz not null default now(),
        purge_after  timestamptz not null
      )`,
      `create index browser_upload_codes_by_purge on browser_upload_codes (purge_after)`,
    ],
  },
  {
    // The migration only adds columns, so an older instance runs on the new schema.
    // A session that a run wrote back has no known person. Its login view starts empty.
    id: '202612170100_browser_session-login-by',
    sql: [
      `alter table browser_connections add column session_login_by text references accounts(id), add column session_login_version bigint`,
      `update browser_connections set session_login_by = session_updated_by, session_login_version = session_version
         where session_enc is not null and session_updated_by is not null`,
    ],
  },
  {
    // The migration only adds a table, so an older instance runs on the new schema.
    id: '202612210100_browser_session-file-keys',
    sql: [
      `create table browser_upload_keys (
        code_hash        bytea primary key references browser_upload_codes(code_hash) on delete cascade,
        private_key_enc  bytea not null,
        purge_after      timestamptz not null
      )`,
      `create index browser_upload_keys_by_purge on browser_upload_keys (purge_after)`,
    ],
  },
];

/**
 * The retention targets of the browser module: each upload code after its `purge_after`,
 * and each key of a session file after the expiry of its code.
 */
export const browserRetention: RetentionTarget[] = [
  { table: 'browser_upload_codes', column: 'purge_after', idColumn: 'code_hash' },
  { table: 'browser_upload_keys', column: 'purge_after', idColumn: 'code_hash' },
];
