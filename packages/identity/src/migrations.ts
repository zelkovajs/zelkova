import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';

import { ZelkovaError } from '@zelkovajs/contracts';
import type { AccountId } from '@zelkovajs/contracts';
import type { Migration, StoreContribution, SystemStore } from '@zelkovajs/store';

/** The module name of identity in `schema_migrations`. */
export const IDENTITY_MODULE = 'identity';

/** The stored secret that Better Auth reads as its `secret`. */
export const AUTH_SECRET = 'identity.auth-secret';

/**
 * The actor of the changes that `zelkova migrate` makes, such as the creation of
 * `identity.auth-secret`. No account exists at the first migrate, so the actor is this
 * fixed ID. No account row has it.
 */
export const MIGRATE_ACTOR = 'acc_00000000000000000000000000' as AccountId;

/**
 * The migrations of identity. The Application spec orders the modules as system
 * store, logger, identity and runtime, so each ID sorts after each logger migration.
 */
export const identityMigrations: Migration[] = [
  {
    id: '202611260200_identity_accounts',
    async up(tx) {
      await sql`create table accounts (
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
      )`.execute(tx);
      await sql`create unique index accounts_email on accounts (email) where email is not null`.execute(tx);
      await sql`create unique index accounts_service_name on accounts (service_name) where service_name is not null`.execute(tx);
      await sql`create table role_assignments (
        account_id   text not null references accounts(id),
        role         text not null,
        assigned_by  text not null references accounts(id),
        assigned_at  timestamptz not null default now(),
        primary key (account_id, role)
      )`.execute(tx);
      await sql`create table invitations (
        id          text primary key,
        account_id  text not null references accounts(id),
        token_hash  bytea not null unique,
        expires_at  timestamptz not null,
        used_at     timestamptz,
        created_by  text references accounts(id),
        created_at  timestamptz not null default now()
      )`.execute(tx);
    },
  },
  {
    // The schema that the generator of Better Auth 1.7 produces for the options of
    // `betterAuthOptions`. Zelkova never runs the migrate command of Better Auth.
    id: '202611260210_identity_auth-tables',
    async up(tx) {
      await sql`create table "auth_users" ("id" text not null primary key, "name" text not null, "email" text not null unique, "email_verified" boolean not null, "image" text, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz default CURRENT_TIMESTAMP not null)`.execute(tx);
      await sql`create table "auth_sessions" ("id" text not null primary key, "expires_at" timestamptz not null, "token" text not null unique, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz not null, "ip_address" text, "user_agent" text, "user_id" text not null references "auth_users" ("id") on delete cascade)`.execute(tx);
      await sql`create table "auth_credentials" ("id" text not null primary key, "account_id" text not null, "provider_id" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "access_token" text, "refresh_token" text, "id_token" text, "access_token_expires_at" timestamptz, "refresh_token_expires_at" timestamptz, "scope" text, "password" text, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz not null)`.execute(tx);
      await sql`create table "auth_verifications" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expires_at" timestamptz not null, "created_at" timestamptz default CURRENT_TIMESTAMP not null, "updated_at" timestamptz default CURRENT_TIMESTAMP not null)`.execute(tx);
      await sql`create index "auth_sessions_user_id_idx" on "auth_sessions" ("user_id")`.execute(tx);
      await sql`create index "auth_credentials_user_id_idx" on "auth_credentials" ("user_id")`.execute(tx);
      await sql`create index "auth_verifications_identifier_idx" on "auth_verifications" ("identifier")`.execute(tx);
    },
  },
  {
    // One row for each failed sign-in. The limit of failed sign-ins for one email
    // reads the rows of the last 30 minutes. SPECS.md names no table for this rule.
    id: '202611260220_identity_sign-in-failures',
    async up(tx) {
      await sql`create table sign_in_failures (
        id         bigint generated always as identity primary key,
        email      text not null,
        failed_at  timestamptz not null
      )`.execute(tx);
      await sql`create index sign_in_failures_by_email on sign_in_failures (email, failed_at)`.execute(tx);
    },
  },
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

/** The contribution of identity to the system store. Retention rules arrive in a later milestone. */
export const identityContribution: StoreContribution = {
  module: IDENTITY_MODULE,
  migrations: identityMigrations,
  // Identity uses the auth secret for the life of the deployment, so nobody can delete it.
  secretReferences: () => ({ [AUTH_SECRET]: [IDENTITY_MODULE] }),
  upgrade: createAuthSecret,
};
