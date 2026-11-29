import { randomBytes } from 'node:crypto';


import { MIGRATE_ACTOR, ZelkovaError } from '../contracts/index.js';
import type { Migration, RetentionTarget, StoreContribution, SystemStore } from '../store/index.js';

/** The module name of identity in `schema_migrations`. */
export const IDENTITY_MODULE = 'identity';

/** The stored secret that Better Auth reads as its `secret`. */
export const AUTH_SECRET = 'identity.auth-secret';

/** `@zelkovajs/contracts` defines the actor of `zelkova migrate`. Identity exports it again. */
export { MIGRATE_ACTOR };

/**
 * The migrations of identity. The Application spec orders the modules as system
 * store, logger, identity and runtime, so each ID sorts after each logger migration.
 */
export const identityMigrations: Migration[] = [
  {
    id: '202611260200_identity_accounts',
    sql: [
      `create table accounts (
        id            text primary key,
        kind          text not null check (kind in ('person','service')),
        display_name  text not null,
        email         text,
        service_name  text,
        status        text not null check (status in ('invited','active','suspended')),
        system_role   text not null default 'member' check (system_role in ('owner','admin','member')),
        created_by    text references accounts(id),
        created_at    timestamptz not null default now(),
        updated_at    timestamptz not null default now(),
        suspended_at  timestamptz,
        suspended_by  text references accounts(id),
        check ((kind = 'person'  and email is not null and service_name is null)
            or (kind = 'service' and email is null and service_name is not null and system_role = 'member'))
      )`,
      `create unique index accounts_email on accounts (email) where email is not null`,
      `create unique index accounts_service_name on accounts (service_name) where service_name is not null`,
      `create table role_assignments (
        account_id   text not null references accounts(id),
        role         text not null,
        assigned_by  text not null references accounts(id),
        assigned_at  timestamptz not null default now(),
        primary key (account_id, role)
      )`,
      `create table invitations (
        id          text primary key,
        account_id  text not null references accounts(id),
        token_hash  bytea not null unique,
        expires_at  timestamptz not null,
        used_at     timestamptz,
        created_by  text references accounts(id),
        created_at  timestamptz not null default now()
      )`,
    ],
  },
  {
    // The schema that the generator of Better Auth 1.7 produces for the options of
    // `betterAuthOptions`. Zelkova never runs the migrate command of Better Auth.
    id: '202611260210_identity_auth-tables',
    sql: [
      `create table "auth_users" ("id" text not null primary key, "name" text not null, "email" text not null unique, "email_verified" boolean not null, "image" text, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz default CURRENT_TIMESTAMP not null)`,
      `create table "auth_sessions" ("id" text not null primary key, "expires_at" timestamptz not null, "token" text not null unique, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz not null, "ip_address" text, "user_agent" text, "user_id" text not null references "auth_users" ("id") on delete cascade)`,
      `create table "auth_credentials" ("id" text not null primary key, "account_id" text not null, "provider_id" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "access_token" text, "refresh_token" text, "id_token" text, "access_token_expires_at" timestamptz, "refresh_token_expires_at" timestamptz, "scope" text, "password" text, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz not null)`,
      `create table "auth_verifications" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expires_at" timestamptz not null, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz default CURRENT_TIMESTAMP not null)`,
      `create index "auth_sessions_user_id_idx" on "auth_sessions" ("user_id")`,
      `create index "auth_credentials_user_id_idx" on "auth_credentials" ("user_id")`,
      `create index "auth_verifications_identifier_idx" on "auth_verifications" ("identifier")`,
    ],
  },
  {
    // One row for each failed sign-in. The limit of failed sign-ins for one email
    // reads the rows of the last 30 minutes. SPECS.md names no table for this rule.
    id: '202611260220_identity_sign-in-failures',
    sql: [
      `create table sign_in_failures (
        id         bigint generated always as identity primary key,
        email      text not null,
        failed_at  timestamptz not null
      )`,
      `create index sign_in_failures_by_email on sign_in_failures (email, failed_at)`,
    ],
  },
  {
    // The retention job reads `purge_after`. PostgreSQL computes each column from
    // the row, so no write of identity or of Better Auth sets it. A generated column
    // needs an immutable expression, and `timestamptz + interval` is not immutable.
    // So the invitation column adds the 30 days in UTC.
    id: '202611270230_identity_purge-after',
    sql: [
      `alter table invitations add column purge_after timestamptz generated always as (
        case when used_at is null
          then ((expires_at at time zone 'UTC') + interval '30 days') at time zone 'UTC'
        end
      ) stored`,
      `alter table "auth_sessions" add column "purge_after" timestamptz generated always as ("expires_at") stored`,
      `alter table "auth_verifications" add column "purge_after" timestamptz generated always as ("expires_at") stored`,
      `create index invitations_by_purge on invitations (purge_after) where purge_after is not null`,
      `create index "auth_sessions_by_purge" on "auth_sessions" ("purge_after")`,
      `create index "auth_verifications_by_purge" on "auth_verifications" ("purge_after")`,
    ],
  },
  {
    // A null assigner means that the system assigned the role, as `created_by` does
    // for the first owner. No account row holds `MIGRATE_ACTOR`, so the foreign key
    // refuses it. The migration only relaxes a constraint, so each old row stays valid.
    id: '202611270240_identity_system-assigner',
    sql: [`alter table role_assignments alter column assigned_by drop not null`],
  },
];

/**
 * The retention rules of identity, as SPECS.md states. An unused invitation goes 30
 * days after it expires. A used invitation has no `purge_after`, so it stays. An
 * expired Better Auth session or verification goes at once.
 *
 * SPECS.md also names link challenges, revoked grants, revoked service credentials
 * and revoked adapter registrations. They have no tables yet, so they have no rule.
 * The job never deletes an account, because runs and logs refer to accounts.
 */
export const identityRetention: RetentionTarget[] = [
  { table: 'invitations', column: 'purge_after' },
  { table: 'auth_sessions', column: 'purge_after' },
  { table: 'auth_verifications', column: 'purge_after' },
];

/**
 * The upgrade hook of identity. On the first `zelkova migrate`, it creates the stored
 * secret `identity.auth-secret`: kind `internal`, 32 random bytes. Each later
 * migrate finds the secret and keeps it, because a new secret ends every session.
 */
export async function createAuthSecret(store: SystemStore): Promise<void> {
  try {
    await store.secrets.use(AUTH_SECRET);
    return;
  } catch (error) {
    if (!(error instanceof ZelkovaError && error.code === 'not_found')) throw error;
  }
  await store.secrets.put(AUTH_SECRET, 'internal', randomBytes(32).toString('base64'), MIGRATE_ACTOR);
}

/** The contribution of identity to the system store: its migrations, its retention rules and its secret. */
export const identityContribution: StoreContribution = {
  module: IDENTITY_MODULE,
  migrations: identityMigrations,
  retention: identityRetention,
  // Identity uses the auth secret for the life of the deployment, so nobody can delete it.
  secretReferences: () => ({ [AUTH_SECRET]: [IDENTITY_MODULE] }),
  upgrade: createAuthSecret,
};
