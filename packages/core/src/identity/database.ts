import type { ColumnType } from 'kysely';

import type { AccountStatus, SystemRole } from './types.js';

/** A column that PostgreSQL fills with a default on insert, and that no update changes. */
type CreatedAt = ColumnType<Date, Date | undefined, never>;

/** A nullable timestamp that an insert can leave out. */
type OptionalTime = ColumnType<Date | null, Date | null | undefined, Date | null>;

export interface AccountsTable {
  id: string;
  kind: 'person' | 'service';
  display_name: string;
  email: string | null;
  service_name: string | null;
  status: AccountStatus;
  system_role: ColumnType<SystemRole, SystemRole | undefined, SystemRole>;
  created_by: string | null;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date | undefined, Date>;
  suspended_at: OptionalTime;
  suspended_by: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface RoleAssignmentsTable {
  account_id: string;
  role: string;
  /** Null when the system assigned the role. */
  assigned_by: string | null;
  assigned_at: CreatedAt;
}

export interface InvitationsTable {
  id: string;
  account_id: string;
  token_hash: Buffer;
  expires_at: Date;
  used_at: OptionalTime;
  created_by: string | null;
  created_at: CreatedAt;
  /** A generated column. PostgreSQL computes it, so no write sets it. */
  purge_after: ColumnType<Date | null, never, never>;
}

export interface SignInFailuresTable {
  id: ColumnType<string, never, never>;
  email: string;
  failed_at: Date;
}

/**
 * The tables of Better Auth that identity reads directly. Better Auth writes them
 * through its own adapter. The tests read the other columns.
 */
export interface AuthUsersTable {
  id: string;
  name: string;
  email: string;
  /** True after the first TOTP code of an enrollment. The `twoFactor` plugin writes it. */
  two_factor_enabled: boolean | null;
}

/** The passkeys of the passkey plugin. */
export interface AuthPasskeysTable {
  id: string;
  user_id: string;
}

/** The TOTP rows of the `twoFactor` plugin. */
export interface AuthTwoFactorsTable {
  id: string;
  user_id: string;
}

export interface AuthSessionsTable {
  id: string;
  token: string;
  user_id: string;
  expires_at: Date;
  updated_at: Date;
}

export interface AuthCredentialsTable {
  id: string;
  user_id: string;
  provider_id: string;
  password: string | null;
}

/** A row of `client_grants`: one person allowed one OAuth client to act for them. */
export interface ClientGrantsTable {
  id: string;
  account_id: string;
  /** `auth_oauth_clients.client_id`: for a CIMD client, the URL of its metadata document. */
  oauth_client_id: string;
  client_name: string;
  /** Null means each permission of the account, now and later. */
  scope: string[] | null;
  created_at: CreatedAt;
  last_used_at: OptionalTime;
  revoked_at: OptionalTime;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
  /** A generated column: `revoked_at` plus one year. PostgreSQL computes it, so no write sets it. */
  purge_after: ColumnType<Date | null, never, never>;
}

/**
 * A row of `service_credentials`: one client credential of a service account. The
 * OAuth client has only the `client_credentials` grant. Better Auth stores the hash of
 * its secret, and identity stores no secret.
 */
export interface ServiceCredentialsTable {
  id: string;
  account_id: string;
  /** `auth_oauth_clients.client_id`. */
  oauth_client_id: string;
  created_by: string;
  created_at: CreatedAt;
  last_used_at: OptionalTime;
  revoked_at: OptionalTime;
  /** A generated column: `revoked_at` plus one year. PostgreSQL computes it, so no write sets it. */
  purge_after: ColumnType<Date | null, never, never>;
}

/** A row of `adapter_registrations`: one chat service adapter, such as a Slack bot, and the hash of its credential. */
export interface AdapterRegistrationsTable {
  id: string;
  /** Unique, also among the revoked registrations. */
  name: string;
  provider: string;
  /** For example the Slack team ID. An empty string when the user IDs of the platform are global. */
  tenant: ColumnType<string, string | undefined, string>;
  /** The SHA-256 of the credential. Identity never stores the credential. */
  credential_hash: Buffer;
  auto_link_by_email: ColumnType<boolean, boolean | undefined, boolean>;
  status: 'active' | 'revoked';
  created_by: string;
  created_at: CreatedAt;
  revoked_at: OptionalTime;
  last_used_at: OptionalTime;
  /** A generated column: `revoked_at` plus one year. PostgreSQL computes it, so no write sets it. */
  purge_after: ColumnType<Date | null, never, never>;
}

/** A row of `linked_identities`: one platform user, such as a Slack user, linked to one account. */
export interface LinkedIdentitiesTable {
  id: string;
  account_id: string;
  provider: string;
  tenant: ColumnType<string, string | undefined, string>;
  external_id: string;
  display_name: ColumnType<string | null, string | null | undefined, string | null>;
  verified_via: 'oauth' | 'channel-code' | 'email-policy';
  verified_at: Date;
  created_at: CreatedAt;
}

/**
 * A row of `link_blocks`: one chat account that the automatic link by email does not
 * link. A link removal writes it. A link with a code, or an administrator, deletes it.
 */
export interface LinkBlocksTable {
  provider: string;
  tenant: ColumnType<string, string | undefined, string>;
  external_id: string;
  /** The display name of the chat account. Null when the link had none, or for a block from before #510. */
  display_name: ColumnType<string | null, string | null | undefined, string | null>;
  /** The account of the removed link. Null for a block from before #510. */
  account_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The account that removed the link. */
  blocked_by: string;
  created_at: CreatedAt;
}

/**
 * A row of `link_states`: one open sign-in to a chat service from the Connections page, from
 * `startFromWeb` to `completeFromWeb`. Identity stores only the hash of the `state`.
 */
export interface LinkStatesTable {
  /** The SHA-256 of the `state` of the authorization request. */
  state_hash: Buffer;
  /** The account of the session that started the sign-in. */
  account_id: string;
  provider: string;
  expires_at: Date;
  created_at: CreatedAt;
  /** A generated column: `expires_at` plus one day. PostgreSQL computes it, so no write sets it. */
  purge_after: ColumnType<Date, never, never>;
}

/**
 * A row of `link_challenges`: one open link of a platform user, from `startFromChannel`
 * to `confirmFromChannel`. Identity stores only the hashes of the token and the code.
 */
export interface LinkChallengesTable {
  /** The SHA-256 of the token in the link URL. */
  token_hash: Buffer;
  adapter_id: string;
  platform_user_id: string;
  display_name: ColumnType<string | null, string | null | undefined, string | null>;
  /** The account of the person who confirmed on the web. Null until the confirm. */
  account_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The SHA-256 of the six-digit code. Set together with `account_id`. */
  code_hash: ColumnType<Buffer | null, Buffer | null | undefined, Buffer | null>;
  attempts: ColumnType<number, number | undefined, number>;
  expires_at: Date;
  created_at: CreatedAt;
  /** A generated column: `expires_at` plus one day. PostgreSQL computes it, so no write sets it. */
  purge_after: ColumnType<Date, never, never>;
}

/**
 * The OAuth client rows that identity reads. Better Auth writes them. Identity deletes
 * the client of a revoked service credential, and the client of a credential that it
 * could not record.
 */
export interface AuthOAuthClientsTable {
  id: string;
  client_id: string;
  name: string | null;
}

/** The signing keys of the `jwt` plugin. Identity reads the public keys to check an access token. */
export interface AuthJwksTable {
  id: string;
  /** A public JWK, as JSON text. */
  public_key: string;
  alg: string | null;
  crv: string | null;
}

/** The columns of the OAuth token and consent rows that a revoke deletes. Better Auth writes them. */
interface AuthOAuthRowOfUser {
  id: string;
  client_id: string;
  user_id: string | null;
}

declare module '../store/index.js' {
  interface Database {
    client_grants: ClientGrantsTable;
    service_credentials: ServiceCredentialsTable;
    adapter_registrations: AdapterRegistrationsTable;
    linked_identities: LinkedIdentitiesTable;
    link_challenges: LinkChallengesTable;
    link_blocks: LinkBlocksTable;
    link_states: LinkStatesTable;
    auth_oauth_clients: AuthOAuthClientsTable;
    auth_jwks: AuthJwksTable;
    auth_oauth_refresh_tokens: AuthOAuthRowOfUser;
    auth_oauth_access_tokens: AuthOAuthRowOfUser;
    auth_oauth_consents: AuthOAuthRowOfUser;
    accounts: AccountsTable;
    role_assignments: RoleAssignmentsTable;
    invitations: InvitationsTable;
    sign_in_failures: SignInFailuresTable;
    auth_users: AuthUsersTable;
    auth_sessions: AuthSessionsTable;
    auth_credentials: AuthCredentialsTable;
    auth_passkeys: AuthPasskeysTable;
    auth_two_factors: AuthTwoFactorsTable;
  }
}
