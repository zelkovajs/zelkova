import type {
  Account,
  AccountFactors,
  AccountId,
  AccountStatus,
  AdapterRegistration,
  AdapterRegistrationId,
  Caller,
  ClientGrant,
  GrantId,
  LinkChallenge,
  LinkCode,
  LinkBlock,
  LinkId,
  LinkedIdentity,
  Permission,
  ServiceCredential,
  ServiceCredentialId,
  SystemRole,
  Timestamp,
} from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

// The types in this file are copied from SPECS.md, section "Identity", part
// "2. Public interface". Milestone 1 builds a part of that interface. The comments
// name each part that a later milestone adds.

// The core contracts own `Account`, `ClientGrant` and `AdapterRegistration`, because
// `/v1` routes return them. Identity exports them again.
export type { Account, AccountStatus, AdapterRegistration, ClientGrant, LinkBlock, LinkChallenge, LinkCode, LinkedIdentity, SystemRole };

/** The protected resources of the OAuth server: `<publicUrl>/v1` and `<publicUrl>/mcp`. */
export type TokenResource = 'api' | 'mcp';

/** Turns credentials into callers. Used only by entry points. */
export interface Authenticator {
  /**
   * A browser session (console, web apps). Resolves null when there is no valid session cookie.
   * When the call extends the session, it appends the new session cookie to
   * `responseHeaders` as `Set-Cookie`. The entry point sends those headers with its response.
   */
  session(headers: Headers, responseHeaders?: Headers): Promise<Caller | null>;
  /**
   * An OAuth access token, for the resource `api` (`/v1`) or `mcp`: the token of a client
   * grant, or the token of the client credentials of a service account. Each call reads
   * the grant or the credential, so a revoke applies at once. A valid call sets
   * `last_used_at` of the grant or the credential, at most once a minute. The caller of
   * a service credential has `via: { kind: 'service-credentials' }`.
   * @throws {ZelkovaError} `unauthenticated` for a bad, expired or opaque token, a token
   *   of a different resource, a grant or a credential that is not active, or an account
   *   that is not active. `permission_denied` with `details.reason = 'suspended'` for a
   *   suspended account.
   */
  bearer(token: string, resource: TokenResource): Promise<Caller>;
  /**
   * A registered chat service adapter that acts for one platform user. The checks, in order:
   * an active registration for the credential, a link of the platform user on the
   * provider and the tenant of the registration, and an active account. A valid call
   * sets `last_used_at` of the registration, at most once a minute.
   *
   * If the platform user has no link and no block, the registration has
   * `autoLinkByEmail`, and `hints.verifiedEmail` matches exactly one active person
   * account, the call links the platform user to that account with
   * `verified_via: 'email-policy'` first. `Links.remove` stores the block.
   * @throws {ZelkovaError} `unauthenticated` for an unknown or revoked credential, or an
   *   account that is not active. `unauthenticated` with `details.reason = 'not_linked'`
   *   for a platform user without a link. `permission_denied` with
   *   `details.reason = 'suspended'` for a suspended account. `invalid_input` for an
   *   empty platform user ID, or one longer than 256 characters.
   */
  adapter(credential: string, platformUserId: string, hints?: { verifiedEmail?: string }): Promise<Caller>;
  /**
   * A registered chat service adapter that acts for itself, for the outbox endpoints. A valid
   * call sets `last_used_at`, as `adapter` does.
   * @throws {ZelkovaError} `unauthenticated` for an unknown or revoked credential.
   */
  adapterOnly(credential: string): Promise<AdapterRegistration>;
}

/** Read side, for access management. */
export interface RoleReader {
  roles(accountId: AccountId): Promise<Pick<Account, 'kind' | 'status' | 'systemRole' | 'appRoles'>>;
  /** Every application role assigned to any account, with counts; used for the startup check. */
  assignedAppRoles(): Promise<ReadonlyMap<string, number>>;
}

/** Reads one account. The web server uses it for `GET /v1/me`. */
export interface AccountReader {
  /**
   * The account with its application roles.
   * @throws {ZelkovaError} `not_found` if the account does not exist.
   */
  get(accountId: AccountId): Promise<Account>;
}

/**
 * The client grants of OAuth clients. Each method needs a caller that signed in with
 * a session, so an OAuth client cannot read or revoke a grant.
 */
export interface Grants {
  /**
   * The grants of the account, the newest first. The list holds the revoked grants
   * until the retention job deletes them. The grants of a different account need
   * `zelkova:accounts`.
   * @throws {ZelkovaError} `permission_denied` with `details.reason = 'session_required'`
   *   for a caller without a session.
   */
  list(actor: Caller, accountId: AccountId): Promise<ClientGrant[]>;
  /**
   * Sets `revoked_at` and `revoked_by`. Deletes the refresh tokens, the access token
   * rows and the consent of the client for the account, and writes an `admin` log entry
   * in the same transaction. A revoked grant does not change. The grant of a different
   * account needs `zelkova:accounts`.
   * @throws {ZelkovaError} `not_found` for an unknown grant, or a grant of a different
   *   account without `zelkova:accounts`. `permission_denied` with
   *   `details.reason = 'session_required'` for a caller without a session.
   */
  revoke(actor: Caller, grantId: GrantId): Promise<void>;
}

/**
 * The links of chat accounts to Zelkova accounts. A link needs proof that the person
 * holds both accounts.
 */
export interface Links {
  /** The chat services of `identity.linkProviders`, in the order of the setting. */
  providers(): string[];
  /**
   * Flow 1: starts the sign-in to a chat service. Identity stores the SHA-256 of a new
   * `state` with the account of the session, valid for 10 minutes. It returns the URL
   * of the sign-in page of the provider.
   * @throws {ZelkovaError} `permission_denied` with `details.reason = 'session_required'`
   *   for a caller without a session. `invalid_input` for a chat service that is not in
   *   `identity.linkProviders`. `source_unavailable` if the provider does not answer.
   */
  startFromWeb(actor: Caller, provider: string): Promise<{ url: string; expiresAt: Timestamp }>;
  /**
   * Flow 1: the callback of the sign-in. Identity uses the `state` once, exchanges the
   * code for an ID token, and links the chat account with `verified_via: 'oauth'`. The
   * link deletes a block of the chat account and writes an `admin` log entry. A link of
   * the same chat account to the same account does not change.
   * @throws {ZelkovaError} `not_found` for a wrong, used or expired `state`, or a `state`
   *   of a different account. `conflict` if the chat account has a link to a different
   *   account. `invalid_input` if the provider refuses the code.
   *   `source_unavailable` if the provider does not answer.
   */
  completeFromWeb(actor: Caller, state: string, code: string): Promise<LinkedIdentity>;
  /**
   * The chat session manager calls it for a platform user without a link. It returns a
   * one-time URL `<publicUrl>/link/<token>` that is valid for `identity.linkChallengeTtl`.
   * The URL replaces each older open URL of the same platform user. Identity stores
   * only the SHA-256 of the token.
   * @throws {ZelkovaError} `not_found` for an unknown or revoked registration.
   *   `invalid_input` for a bad platform user ID or display name.
   */
  startFromChannel(adapterId: AdapterRegistrationId, platformUserId: string, displayName?: string):
    Promise<{ url: string; expiresAt: Timestamp }>;
  /**
   * The chat session manager calls it with each six-digit message of a platform user.
   * A code of the challenge of the same platform user creates the link with
   * `verified_via: 'channel-code'`, deletes the challenge and writes an `admin` log
   * entry. Each other code gives `no-match`. A wrong code counts against the challenge
   * of the platform user, and the fifth wrong code deletes the challenge.
   * @throws {ZelkovaError} `conflict` if the platform user has a link to a different
   *   account. The message does not name that account.
   */
  confirmFromChannel(adapterId: AdapterRegistrationId, platformUserId: string, code: string):
    Promise<'linked' | 'no-match'>;
  /**
   * What the `/link/<token>` page shows before the person confirms. Needs a session.
   * @throws {ZelkovaError} `not_found` for an unknown or expired token, or a challenge
   *   that a different account confirmed. `permission_denied` with
   *   `details.reason = 'session_required'` for a caller without a session.
   */
  challenge(actor: Caller, token: string): Promise<LinkChallenge>;
  /**
   * The signed-in person confirms the challenge. Identity records the account on the
   * challenge and returns a new six-digit code. Identity stores only the SHA-256 of the
   * code. The errors are the same as for `challenge`.
   */
  confirmOnWeb(actor: Caller, token: string): Promise<LinkCode>;
  /**
   * The links of the account, the newest first. The links of a different account need
   * `zelkova:accounts`.
   * @throws {ZelkovaError} `permission_denied` for the links of a different account.
   */
  list(actor: Caller, accountId: AccountId): Promise<LinkedIdentity[]>;
  /**
   * Deletes the link and writes an `admin` log entry. The next request of the adapter
   * for that platform user gives `not_linked`. The link of a different account needs
   * `zelkova:accounts`.
   *
   * The call also stores a block for the chat account: the provider, the tenant and the
   * external ID. While the block exists, the automatic link by email does not link that
   * chat account. A link with a code from the chat deletes the block. The block also
   * holds the display name of the chat account and the account of the link.
   * @throws {ZelkovaError} `not_found` for an unknown link, or a link of a different
   *   account without `zelkova:accounts`.
   */
  remove(actor: Caller, linkId: LinkId): Promise<void>;
  /**
   * The blocks, the newest first, a page at a time. Needs `zelkova:accounts`. The
   * cursor is the `next` of the page before. Callers treat it as opaque.
   * @throws {ZelkovaError} `permission_denied` without `zelkova:accounts`.
   *   `invalid_input` for a bad cursor or a limit outside 1 to 200.
   */
  listBlocks(actor: Caller, query?: { cursor?: string; limit?: number }): Promise<{ items: LinkBlock[]; next?: string }>;
  /**
   * Deletes the block of the chat account and writes an `admin` log entry. Then the
   * automatic link by email can link that chat account again. A chat account without a
   * block does not change. The `link.remove` log entry holds the three values.
   * @throws {ZelkovaError} `permission_denied` without `zelkova:accounts`.
   *   `invalid_input` for a value that is not a string.
   */
  unblock(actor: Caller, chatAccount: Pick<LinkedIdentity, 'provider' | 'tenant' | 'externalId'>): Promise<void>;
}

/** The input of `zelkova accounts create-owner`. */
export interface CreateOwnerInput {
  email: string;
  displayName: string;
  /**
   * The application roles of the owner. The caller checks each name against the roles
   * file. The owner holds each role at once, in the same transaction as the account.
   */
  appRoles?: readonly string[];
}

/**
 * Administration. Every method checks the actor's permissions through access
 * management and writes an `admin` log entry in the transaction of the change.
 */
export interface IdentityAdmin {
  /**
   * Creates an invited person account and an invitation that is valid for 7 days.
   * Needs `zelkova:accounts`. An `admin` or `owner` system role also needs
   * `zelkova:admins`. Application roles also need `zelkova:roles`.
   * @throws {ZelkovaError} `conflict` if a different account uses the email.
   *   `invalid_input` for a bad input or a role that the roles file does not define.
   */
  invite(actor: Caller, input: { email: string; displayName: string; systemRole?: SystemRole; appRoles?: string[] }):
    Promise<{ account: Account; inviteUrl: string }>;
  /**
   * Ends the open invitations of the account and issues a new one. For an active
   * account it is the v0 password reset: the acceptance replaces the password and
   * ends the sessions. Needs `zelkova:accounts`, and `zelkova:admins` for an
   * `admin` or `owner` target.
   * @throws {ZelkovaError} `not_found` for an unknown account. `conflict` for a
   *   suspended account. `invalid_input` for a service account.
   */
  reissueInvite(actor: Caller, accountId: AccountId): Promise<{ inviteUrl: string }>;
  /**
   * Creates an active service account with the system role `member`. Needs
   * `zelkova:accounts`, and `zelkova:roles` for application roles.
   * @throws {ZelkovaError} `conflict` if a different service account has the name.
   *   `invalid_input` for a bad input or a role that the roles file does not define.
   */
  createServiceAccount(actor: Caller, input: { serviceName: string; displayName: string; appRoles?: string[] }): Promise<Account>;
  /**
   * Creates an OAuth client with only the `client_credentials` grant for the service
   * account, and records it as a credential. Only this response holds the secret.
   * Better Auth stores only its hash. Needs `zelkova:accounts`.
   * @throws {ZelkovaError} `not_found` for an unknown account. `invalid_input` for a
   *   person account. `conflict` if the account has two active credentials.
   */
  issueServiceCredential(actor: Caller, accountId: AccountId):
    Promise<{ id: ServiceCredentialId; clientId: string; clientSecret: string }>;
  /**
   * The active credentials of the service account, the newest first. No item holds a
   * secret. Needs `zelkova:accounts`.
   * @throws {ZelkovaError} `not_found` for an unknown account. `invalid_input` for a
   *   person account.
   */
  listServiceCredentials(actor: Caller, accountId: AccountId): Promise<ServiceCredential[]>;
  /**
   * Revokes the credential. The next request with a token of its client fails, and the
   * client gets no new token. Needs `zelkova:accounts`. A revoked credential does not
   * change.
   * @throws {ZelkovaError} `not_found` for an unknown credential.
   */
  revokeServiceCredential(actor: Caller, id: ServiceCredentialId): Promise<void>;
  /**
   * Sets the account `suspended`, deletes its sessions, and emits `account.suspended`
   * after the commit. Needs `zelkova:accounts`, and `zelkova:admins` for an `admin`
   * or `owner` target. An account that is already suspended does not change.
   * @throws {ZelkovaError} `conflict` for the last active owner.
   */
  suspend(actor: Caller, accountId: AccountId, reason: string): Promise<void>;
  /**
   * Sets a suspended account `active` again, or `invited` if the person never
   * accepted an invitation. The person must sign in again. The permissions are the
   * same as for `suspend`.
   */
  reactivate(actor: Caller, accountId: AccountId): Promise<void>;
  /**
   * Gives the account the system role. Needs `zelkova:admins` in a session. A role
   * equal to the current role does not change and writes no entry. An invited or a
   * suspended account can get a new role too. A change to `admin` or `owner` ends each
   * session of the account. The `account.set-system-role` entry holds the role before
   * and after.
   * @throws {ZelkovaError} `not_found` for an unknown account. `invalid_input` for an
   *   unknown role, or for `admin` or `owner` on a service account. `conflict` if the
   *   change ends the last active owner.
   */
  setSystemRole(actor: Caller, accountId: AccountId, role: SystemRole): Promise<void>;
  /**
   * Gives the account an application role. Needs `zelkova:roles`. A role that the
   * account holds already does not change.
   * @throws {ZelkovaError} `invalid_input` for a role that the roles file does not define.
   */
  assignRole(actor: Caller, accountId: AccountId, role: string): Promise<void>;
  /**
   * Removes an application role. Needs `zelkova:roles`. The roles file need not
   * define the role, so an administrator can remove a role that a deploy removed.
   */
  removeRole(actor: Caller, accountId: AccountId, role: string): Promise<void>;
  /**
   * Registers a chat service adapter, such as a Slack bot. Needs `zelkova:adapters`. The
   * credential is `zka_` and 32 random bytes in base64url. Only this response holds
   * it, and identity stores only its SHA-256.
   * @throws {ZelkovaError} `invalid_input` for a bad name, provider or tenant.
   *   `conflict` if a different registration has the name, also a revoked one.
   */
  registerAdapter(actor: Caller, input: { name: string; provider: string; tenant?: string; autoLinkByEmail?: boolean }):
    Promise<{ registration: AdapterRegistration; credential: string }>;
  /**
   * Replaces the credential of an active registration. The old credential fails at
   * once. Needs `zelkova:adapters`.
   * @throws {ZelkovaError} `not_found` for an unknown registration. `conflict` for a
   *   revoked registration.
   */
  rotateAdapterCredential(actor: Caller, id: AdapterRegistrationId): Promise<{ credential: string }>;
  /**
   * Sets the registration `revoked`. The next request with its credential fails.
   * Needs `zelkova:adapters`. A revoked registration does not change.
   * @throws {ZelkovaError} `not_found` for an unknown registration.
   */
  revokeAdapter(actor: Caller, id: AdapterRegistrationId): Promise<void>;
  /**
   * Each registration, the newest first, revoked registrations included. Needs
   * `zelkova:adapters`. The spec does not name this method, so it is an addition for
   * `GET /v1/admin/adapters`.
   */
  listAdapters(actor: Caller): Promise<AdapterRegistration[]>;
  /**
   * Needs `zelkova:accounts`. The accounts come in the order of their IDs. Each one has
   * its second factors as counts and flags, and `null` for a service account.
   */
  listAccounts(actor: Caller, query: { status?: AccountStatus; kind?: Account['kind']; role?: string; cursor?: string; limit?: number }):
    Promise<{ items: (Account & { factors: AccountFactors | null })[]; next?: string }>;
}

/**
 * What `admin` needs from access management. Identity starts before access
 * management, so the application gives it with `attachAccess`.
 */
export interface AdminAccess {
  require(caller: Caller, permissions: readonly Permission[], options?: { attempt?: string }): Promise<void>;
  /** The consent of an OAuth client reads the permissions of the account. Call it inside a scope. */
  effectivePermissions(caller: Caller): Promise<ReadonlySet<Permission>>;
  scope<R>(fn: () => Promise<R>): Promise<R>;
  /** The roles file. `admin` reads only the names. */
  roles(): ReadonlyMap<string, unknown>;
}

/** The identity module of milestones 1 to 4. */
export interface IdentityModule {
  authenticate: Authenticator;
  roles: RoleReader;
  accounts: AccountReader;
  links: Links;
  grants: Grants;
  admin: IdentityAdmin;
  /**
   * Emits after the commit. The router subscribes to cancel or fail the runs of the
   * account. A listener that throws does not change the suspension.
   */
  on(event: 'account.suspended', listener: (accountId: AccountId) => void): void;
  /**
   * Gives `admin` access management. Access management starts after identity, so the
   * application calls this method after it starts access management. The spec does
   * not name this method, so it is an addition.
   */
  attachAccess(access: AdminAccess): void;
  /**
   * `zelkova accounts create-owner`: an invited account with the system role `owner`,
   * and an invitation URL that is valid for 24 hours. It works only while no active
   * owner exists.
   */
  createOwner(input: CreateOwnerInput): Promise<{ account: Account; inviteUrl: string }>;
  /**
   * `zelkova accounts reset-factors`: a new invitation for an active person account,
   * valid for 24 hours. Its acceptance deletes the passkeys and the TOTP row of the
   * account. The spec does not name this method, so it is an addition.
   * @throws {ZelkovaError} `not_found` for an unknown email or an account that is not active.
   */
  resetFactors(email: string): Promise<{ account: Account; inviteUrl: string }>;
  /**
   * Step 5 of the startup: with `identity.requireMfaForAdmins` on, ends each session of
   * an owner or an administrator with no factor. The spec does not name this method, so
   * it is an addition.
   * @returns the count of ended sessions.
   */
  endSessionsWithoutFactor(): Promise<number>;
  /** Better Auth's HTTP handler, mounted by the web server at /auth/*. */
  httpHandler(request: Request): Promise<Response>;
  /**
   * A new `zka_...` credential of the active registration with this name, for a chat
   * service adapter in the instance process (#832). Only the memory of this instance holds
   * it, and it replaces the last one of the registration. The stored credential stays valid.
   * A revoke applies to both at once.
   * @throws {ZelkovaError} `not_found` if no active registration has the name.
   */
  localAdapterCredential(name: string): Promise<{ registration: AdapterRegistration; credential: string }>;
  store: StoreContribution;
}
