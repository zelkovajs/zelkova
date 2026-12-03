import type { Account, AccountId, AccountStatus, Caller, ClientGrant, GrantId, Permission, SystemRole } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

// The types in this file are copied from SPECS.md, section "Identity", part
// "2. Public interface". Milestone 1 builds a part of that interface. The comments
// name each part that a later milestone adds.

// The core contracts own `Account` and `ClientGrant`, because `/v1/me` and
// `/v1/me/grants` return them. Identity exports them again.
export type { Account, AccountStatus, ClientGrant, SystemRole };

/** The protected resources of the OAuth server: `<publicUrl>/v1` and `<publicUrl>/mcp`. */
export type TokenResource = 'api' | 'mcp';

/**
 * Turns credentials into callers. Used only by entry points. `bearer` accepts the
 * tokens of client grants. The tokens of service accounts, `adapter` and
 * `adapterOnly` arrive in milestone 4.
 */
export interface Authenticator {
  /**
   * A browser session (console, web apps). Resolves null when there is no valid session cookie.
   * When the call extends the session, it appends the new session cookie to
   * `responseHeaders` as `Set-Cookie`. The entry point sends those headers with its response.
   */
  session(headers: Headers, responseHeaders?: Headers): Promise<Caller | null>;
  /**
   * An OAuth access token of a client grant, for the resource `api` (`/v1`) or `mcp`.
   * Each call reads the grant, so a revoke applies at once. A valid call sets
   * `last_used_at` of the grant, at most once a minute.
   * @throws {ZelkovaError} `unauthenticated` for a bad, expired or opaque token, a token
   *   of a different resource, a grant that is not active, or an account that is not
   *   active. `permission_denied` with `details.reason = 'suspended'` for a suspended account.
   */
  bearer(token: string, resource: TokenResource): Promise<Caller>;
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
 * Milestone 2 builds the methods below. `setSystemRole`, the service accounts and the
 * adapter registrations arrive in later milestones.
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
  /** Needs `zelkova:accounts`. The accounts come in the order of their IDs. */
  listAccounts(actor: Caller, query: { status?: AccountStatus; kind?: Account['kind']; role?: string; cursor?: string; limit?: number }):
    Promise<{ items: Account[]; next?: string }>;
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

/**
 * The identity module of milestones 1 to 3. `links` and the other credentials arrive
 * in later milestones.
 */
export interface IdentityModule {
  authenticate: Authenticator;
  roles: RoleReader;
  accounts: AccountReader;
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
  /** Better Auth's HTTP handler, mounted by the web server at /auth/*. */
  httpHandler(request: Request): Promise<Response>;
  store: StoreContribution;
}
