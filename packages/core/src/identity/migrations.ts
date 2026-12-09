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
  {
    // The tables of the OAuth server of milestone 3: the signing keys of `jwt()` and
    // the `mcp()` schema of `@better-auth/oauth-provider` 1.7.29. This is the schema
    // that the generator of Better Auth produces for `oauthPlugins` in
    // `engine/oauth.ts`. Each new table is empty, so a database of milestone 2 migrates.
    id: '202612030250_identity_oauth-tables',
    sql: [
      `create table "auth_jwks" ("id" text not null primary key, "public_key" text not null, "private_key" text not null, "created_at" timestamptz not null, "expires_at" timestamptz, "alg" text, "crv" text)`,
      `create table "auth_oauth_clients" ("id" text not null primary key, "client_id" text not null unique, "client_secret" text, "client_discovery_id" text, "disabled" boolean, "skip_consent" boolean, "enable_end_session" boolean, "subject_type" text, "scopes" jsonb, "client_credentials_scopes" jsonb, "user_id" text references "auth_users" ("id") on delete cascade, "created_at" timestamptz, "updated_at" timestamptz, "name" text, "uri" text, "icon" text, "contacts" jsonb, "tos" text, "policy" text, "software_id" text, "software_version" text, "software_statement" text, "redirect_uris" jsonb not null, "post_logout_redirect_uris" jsonb, "backchannel_logout_uri" text, "backchannel_logout_session_required" boolean, "token_endpoint_auth_method" text, "application_type" text, "jwks" text, "jwks_uri" text, "grant_types" jsonb, "response_types" jsonb, "require_pkce" boolean, "dpop_bound_access_tokens" boolean, "reference_id" text, "metadata" jsonb)`,
      `create table "auth_oauth_resources" ("id" text not null primary key, "identifier" text not null unique, "name" text not null, "access_token_ttl" integer, "refresh_token_ttl" integer, "signing_algorithm" text, "signing_key_id" text, "allowed_scopes" jsonb, "custom_claims" jsonb, "dpop_bound_access_tokens_required" boolean, "disabled" boolean, "created_at" timestamptz, "updated_at" timestamptz, "policy_version" integer, "metadata" jsonb)`,
      `create table "auth_oauth_client_resources" ("id" text not null primary key, "client_id" text not null references "auth_oauth_clients" ("client_id") on delete cascade, "resource_id" text not null references "auth_oauth_resources" ("identifier") on delete cascade, "metadata" jsonb, "created_at" timestamptz)`,
      `create table "auth_oauth_refresh_tokens" ("id" text not null primary key, "token" text not null unique, "client_id" text not null references "auth_oauth_clients" ("client_id") on delete cascade, "session_id" text references "auth_sessions" ("id") on delete set null, "user_id" text not null references "auth_users" ("id") on delete cascade, "reference_id" text, "authorization_code_id" text, "resources" jsonb, "requested_user_info_claims" jsonb, "expires_at" timestamptz not null, "created_at" timestamptz not null, "revoked" timestamptz, "rotated_at" timestamptz, "rotation_replay_response" text, "rotation_replay_expires_at" timestamptz, "auth_time" timestamptz, "confirmation" jsonb, "scopes" jsonb not null)`,
      `create table "auth_oauth_access_tokens" ("id" text not null primary key, "token" text not null unique, "client_id" text not null references "auth_oauth_clients" ("client_id") on delete cascade, "session_id" text references "auth_sessions" ("id") on delete set null, "user_id" text references "auth_users" ("id") on delete cascade, "reference_id" text, "authorization_code_id" text, "resources" jsonb, "requested_user_info_claims" jsonb, "refresh_id" text references "auth_oauth_refresh_tokens" ("id") on delete cascade, "expires_at" timestamptz not null, "created_at" timestamptz not null, "revoked" timestamptz, "confirmation" jsonb, "scopes" jsonb not null)`,
      `create table "auth_oauth_consents" ("id" text not null primary key, "client_id" text not null references "auth_oauth_clients" ("client_id") on delete cascade, "user_id" text references "auth_users" ("id") on delete cascade, "reference_id" text, "resources" jsonb, "requested_user_info_claims" jsonb, "scopes" jsonb not null, "created_at" timestamptz not null, "updated_at" timestamptz not null)`,
      `create table "auth_oauth_client_assertions" ("id" text not null primary key, "expires_at" timestamptz not null)`,
      `create index "auth_oauth_clients_user_id_idx" on "auth_oauth_clients" ("user_id")`,
      `create index "auth_oauth_client_resources_client_id_idx" on "auth_oauth_client_resources" ("client_id")`,
      `create index "auth_oauth_client_resources_resource_id_idx" on "auth_oauth_client_resources" ("resource_id")`,
      `create index "auth_oauth_refresh_tokens_client_id_idx" on "auth_oauth_refresh_tokens" ("client_id")`,
      `create index "auth_oauth_refresh_tokens_session_id_idx" on "auth_oauth_refresh_tokens" ("session_id")`,
      `create index "auth_oauth_refresh_tokens_user_id_idx" on "auth_oauth_refresh_tokens" ("user_id")`,
      `create index "auth_oauth_refresh_tokens_authorization_code_id_idx" on "auth_oauth_refresh_tokens" ("authorization_code_id")`,
      `create index "auth_oauth_access_tokens_client_id_idx" on "auth_oauth_access_tokens" ("client_id")`,
      `create index "auth_oauth_access_tokens_session_id_idx" on "auth_oauth_access_tokens" ("session_id")`,
      `create index "auth_oauth_access_tokens_user_id_idx" on "auth_oauth_access_tokens" ("user_id")`,
      `create index "auth_oauth_access_tokens_authorization_code_id_idx" on "auth_oauth_access_tokens" ("authorization_code_id")`,
      `create index "auth_oauth_access_tokens_refresh_id_idx" on "auth_oauth_access_tokens" ("refresh_id")`,
      `create index "auth_oauth_consents_client_id_idx" on "auth_oauth_consents" ("client_id")`,
      `create index "auth_oauth_consents_user_id_idx" on "auth_oauth_consents" ("user_id")`,
      `create unique index "auth_oauth_client_resources_client_id_resource_id_uidx" on "auth_oauth_client_resources" ("client_id", "resource_id")`,
    ],
  },
  {
    // The client grants of milestone 3. Each account has one active grant for each
    // client. The retention job deletes a revoked grant one year after `revoked_at`,
    // so `purge_after` adds the year in UTC, as the invitation column does. The new
    // table is empty, so a database of an earlier version migrates.
    id: '202612030260_identity_client-grants',
    sql: [
      `create table client_grants (
        id               text primary key,
        account_id       text not null references accounts(id),
        oauth_client_id  text not null,
        client_name      text not null,
        scope            text[],
        created_at       timestamptz not null default now(),
        last_used_at     timestamptz,
        revoked_at       timestamptz,
        revoked_by       text references accounts(id),
        purge_after      timestamptz generated always as (
          ((revoked_at at time zone 'UTC') + interval '1 year') at time zone 'UTC'
        ) stored
      )`,
      `create unique index client_grants_active on client_grants (account_id, oauth_client_id) where revoked_at is null`,
      `create index client_grants_by_account on client_grants (account_id, created_at)`,
      `create index client_grants_by_purge on client_grants (purge_after) where purge_after is not null`,
    ],
  },
  {
    // The chat service adapter registrations of milestone 4, and the links that
    // `Authenticator.adapter` reads. The link flows write the links. The retention job
    // deletes a revoked registration one year after `revoked_at`, as for a grant. Each
    // new table is empty, so a database of an earlier version migrates.
    id: '202612050270_identity_adapter-registrations',
    sql: [
      `create table adapter_registrations (
        id                  text primary key,
        name                text not null unique,
        provider            text not null,
        tenant              text not null default '',
        credential_hash     bytea not null unique,
        auto_link_by_email  boolean not null default false,
        status              text not null check (status in ('active','revoked')),
        created_by          text not null references accounts(id),
        created_at          timestamptz not null default now(),
        revoked_at          timestamptz,
        last_used_at        timestamptz,
        purge_after         timestamptz generated always as (
          ((revoked_at at time zone 'UTC') + interval '1 year') at time zone 'UTC'
        ) stored
      )`,
      `create index adapter_registrations_by_purge on adapter_registrations (purge_after) where purge_after is not null`,
      `create table linked_identities (
        id            text primary key,
        account_id    text not null references accounts(id),
        provider      text not null,
        tenant        text not null default '',
        external_id   text not null,
        display_name  text,
        verified_via  text not null check (verified_via in ('oauth','channel-code','email-policy')),
        verified_at   timestamptz not null,
        created_at    timestamptz not null default now(),
        unique (provider, tenant, external_id)
      )`,
      `create index linked_identities_by_account on linked_identities (account_id)`,
    ],
  },
  {
    // The open links from a chat channel of milestone 4. The retention job deletes a
    // challenge one day after it expires, so `purge_after` adds the day in UTC, as the
    // invitation column does. The new table is empty, so a database of an earlier
    // version migrates.
    id: '202612050280_identity_link-challenges',
    sql: [
      `create table link_challenges (
        token_hash        bytea primary key,
        adapter_id        text not null references adapter_registrations(id),
        platform_user_id  text not null,
        display_name      text,
        account_id        text references accounts(id),
        code_hash         bytea,
        attempts          integer not null default 0,
        expires_at        timestamptz not null,
        created_at        timestamptz not null default now(),
        purge_after       timestamptz generated always as (
          ((expires_at at time zone 'UTC') + interval '1 day') at time zone 'UTC'
        ) stored
      )`,
      `create index link_challenges_by_user on link_challenges (adapter_id, platform_user_id)`,
      `create index link_challenges_by_purge on link_challenges (purge_after)`,
    ],
  },
  {
    // The client credentials of service accounts of milestone 4. Each row names one
    // OAuth client that has only the `client_credentials` grant. Better Auth holds the
    // client and the hash of its secret. The retention job deletes a revoked credential
    // one year after `revoked_at`, as for a grant. The new table is empty, so a database
    // of an earlier version migrates.
    id: '202612050290_identity_service-credentials',
    sql: [
      `create table service_credentials (
        id               text primary key,
        account_id       text not null references accounts(id),
        oauth_client_id  text not null unique,
        created_by       text not null references accounts(id),
        created_at       timestamptz not null default now(),
        last_used_at     timestamptz,
        revoked_at       timestamptz,
        purge_after      timestamptz generated always as (
          ((revoked_at at time zone 'UTC') + interval '1 year') at time zone 'UTC'
        ) stored
      )`,
      `create index service_credentials_by_account on service_credentials (account_id, created_at)`,
      `create index service_credentials_by_purge on service_credentials (purge_after) where purge_after is not null`,
    ],
  },
  {
    // The blocks of the automatic link by email (issue #454). A link removal stores a
    // block for the chat account, and the link with a code deletes it. A block has no
    // retention rule: it stays until a code link or an administrator removes it. The
    // new table is empty, so a database of an earlier version migrates.
    id: '202612060300_identity_link-blocks',
    sql: [
      `create table link_blocks (
        provider     text not null,
        tenant       text not null default '',
        external_id  text not null,
        blocked_by   text not null references accounts(id),
        created_at   timestamptz not null default now(),
        primary key (provider, tenant, external_id)
      )`,
    ],
  },
  {
    // The open sign-ins to a chat service from My account (issue #509). The retention
    // job deletes a row one day after it expires, as for a challenge. The new table is
    // empty, so a database of an earlier version migrates.
    id: '202612070310_identity_link-states',
    sql: [
      `create table link_states (
        state_hash   bytea primary key,
        account_id   text not null references accounts(id),
        provider     text not null,
        expires_at   timestamptz not null,
        created_at   timestamptz not null default now(),
        purge_after  timestamptz generated always as (
          ((expires_at at time zone 'UTC') + interval '1 day') at time zone 'UTC'
        ) stored
      )`,
      `create index link_states_by_purge on link_states (purge_after)`,
    ],
  },
  {
    // The passkeys and the TOTP rows of milestone 5 (#484). This is the SQL that the
    // generator of Better Auth 1.7.29 gives for `factorPlugins` in `engine/factors.ts`
    // (decision 0005). The new tables are empty, and the new column has a default, so a
    // database of an earlier version migrates.
    id: '202612070320_identity_passkeys-two-factor',
    sql: [
      `alter table "auth_users" add column "two_factor_enabled" boolean default false`,
      `create table "auth_passkeys" ("id" text not null primary key, "name" text, "public_key" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "credential_id" text not null, "counter" integer not null, "device_type" text not null, "backed_up" boolean not null, "transports" text, "created_at" timestamptz, "aaguid" text)`,
      `create table "auth_two_factors" ("id" text not null primary key, "secret" text not null, "backup_codes" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "verified" boolean, "failed_verification_count" integer, "locked_until" timestamptz)`,
      `create index "auth_passkeys_user_id_idx" on "auth_passkeys" ("user_id")`,
      `create index "auth_passkeys_credential_id_idx" on "auth_passkeys" ("credential_id")`,
      `create index "auth_two_factors_secret_idx" on "auth_two_factors" ("secret")`,
      `create index "auth_two_factors_user_id_idx" on "auth_two_factors" ("user_id")`,
    ],
  },
  {
    // The names of a block for the list of the console (issue #510). A removal copies the
    // display name of the chat account and the account of the removed link. Both columns
    // allow null, so a block from before this migration keeps its row and shows the IDs only.
    id: '202612090330_identity_link-block-names',
    sql: [
      `alter table link_blocks
        add column display_name text,
        add column account_id   text references accounts(id)`,
    ],
  },
];

/**
 * The retention rules of identity, as SPECS.md states. An unused invitation goes 30
 * days after it expires. A used invitation has no `purge_after`, so it stays. An
 * expired Better Auth session or verification goes at once.
 *
 * A revoked client grant, a revoked service credential and a revoked adapter
 * registration go one year after `revoked_at`. A link challenge goes one day after it
 * expires. The job never deletes an account, because runs and logs refer to accounts.
 */
export const identityRetention: RetentionTarget[] = [
  { table: 'invitations', column: 'purge_after' },
  { table: 'auth_sessions', column: 'purge_after' },
  { table: 'auth_verifications', column: 'purge_after' },
  { table: 'client_grants', column: 'purge_after' },
  { table: 'service_credentials', column: 'purge_after' },
  { table: 'adapter_registrations', column: 'purge_after' },
  { table: 'link_challenges', column: 'purge_after', idColumn: 'token_hash' },
  { table: 'link_states', column: 'purge_after', idColumn: 'state_hash' },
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

/**
 * The contribution of identity to the system store: its migrations, its retention rules
 * and its secrets. The secrets are the auth secret and the client secret of each entry
 * of `identity.linkProviders`, so the store refuses to delete a secret that identity uses.
 */
export function identityContributionFor(linkProviders: readonly { provider: string; clientSecret: string }[]): StoreContribution {
  return {
    module: IDENTITY_MODULE,
    migrations: identityMigrations,
    retention: identityRetention,
    secretReferences() {
      // Identity uses the auth secret for the life of the deployment, so nobody can delete it.
      const references: Record<string, string[]> = { [AUTH_SECRET]: [IDENTITY_MODULE] };
      for (const { provider, clientSecret } of linkProviders) (references[clientSecret] ??= []).push(`identity:link.${provider}`);
      return references;
    },
    upgrade: createAuthSecret,
  };
}

/** The contribution of identity without `identity.linkProviders`. */
export const identityContribution: StoreContribution = identityContributionFor([]);
