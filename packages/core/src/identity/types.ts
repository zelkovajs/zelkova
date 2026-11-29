import type { AccountId, Caller, Timestamp } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

// The types in this file are copied from SPECS.md, section "Identity", part
// "2. Public interface". Milestone 1 builds a part of that interface. The comments
// name each part that a later milestone adds.

export type SystemRole = 'owner' | 'admin' | 'member';
export type AccountStatus = 'invited' | 'active' | 'suspended';

export interface Account {
  id: AccountId;
  kind: 'person' | 'service';
  displayName: string;
  email: string | null;          // people only, lowercased
  serviceName: string | null;    // service accounts only, e.g. 'nightly-reports'
  status: AccountStatus;
  systemRole: SystemRole;        // service accounts are always 'member'
  appRoles: readonly string[];   // as stored; may include roles a deploy removed
  createdAt: Timestamp;
}

/**
 * Turns credentials into callers. Used only by entry points. Milestone 1 has
 * `session` only. `bearer`, `adapter` and `adapterOnly` arrive in milestones 3 and 4.
 */
export interface Authenticator {
  /**
   * A browser session (console, web apps). Resolves null when there is no valid session cookie.
   * When the call extends the session, it appends the new session cookie to
   * `responseHeaders` as `Set-Cookie`. The entry point sends those headers with its response.
   */
  session(headers: Headers, responseHeaders?: Headers): Promise<Caller | null>;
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
 * The identity module of milestone 1. `links`, `grants`, `admin` and the
 * `account.suspended` event arrive in later milestones.
 */
export interface IdentityModule {
  authenticate: Authenticator;
  roles: RoleReader;
  accounts: AccountReader;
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
