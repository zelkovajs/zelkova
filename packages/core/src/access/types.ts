import type { AccessCheck, AccountId, Caller, ConnectionDescription, ConnectionDetails, ConnectionView, Explanation, Permission } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

// The types in this file are the public interface of access management.
// `ConnectionBinding.kind` and `close` on `RunningAccess` are
// additions.

export type RoleDefinition = readonly Permission[] | { description?: string; grants: readonly Permission[] };

/** Supplied by the runtime registry at startup: every permission a workflow, tool, operation, or model declares. */
export interface DeclaredPermissions {
  all(): ReadonlyMap<Permission, readonly string[]>; // e.g. 'crm:read' -> ['tool:crm-search', 'operation:crm.findAccounts']
}

/** How an outbound adapter is bound to its connection credential. */
export interface ConnectionBinding {
  adapter: string;                   // e.g. 'crm-db'
  /**
   * The adapter kind, for example 'postgres'. `connections()` returns it.
   */
  kind: string;
  secret: string | null;             // e.g. 'connection.crm-db'; null when the system needs no credential
  open(credential: string | null): Promise<unknown>;
  close(instance: unknown): Promise<void>;
  /** What the adapter reaches and runs. It gets the open instance, or `undefined` for an unavailable adapter. */
  describe?(instance: unknown): ConnectionDescription;
}

export interface OperationRef {
  context: string;                   // e.g. 'crm'
  operation: string;                 // e.g. 'findAccounts'
  requires: readonly Permission[];
  adapters: readonly string[];       // the adapters the context declared
}

export interface AdapterSet { get<T>(adapter: string): T }

// The core contracts own `ConnectionView`, because `GET /v1/admin/connections` returns it.
export type ConnectionInfo = ConnectionView;

// The core contracts own `Explanation`, because `GET /v1/me` returns it. Access management exports it again.
export type { Explanation };

/** Matches run_waits.answerable_by. */
export type AnswerRule =
  ({ starter: true } | { permission: Permission; excludeStarter?: boolean }
   | { account: AccountId })  // milestone 7: the re-login wait of a browser connection
  & { humanOnly?: boolean }; // set by the runtime on every approval wait for an action tool

export interface AccessManagement extends AccessCheck {
  /**
   * Resolves if the caller holds every permission. `attempt` names what the caller
   * tried, for the `access.denied` entry, for example 'tool:crm-search'.
   */
  require(caller: Caller, permissions: readonly Permission[], options?: { attempt?: string }): Promise<void>;
  /**
   * Resolves if the caller holds at least one `zelkova:` permission: the caller is an
   * administrator. Otherwise it writes an `access.denied` entry and throws
   * `permission_denied` with no `details.missing`. `attempt` is as in `require`.
   */
  requireAdministrator(caller: Caller, options?: { attempt?: string }): Promise<void>;
  /** Runs fn inside a permission cache scope. Entry points wrap each request, and the runtime wraps each run resume. */
  scope<R>(fn: () => Promise<R>): Promise<R>;
  /**
   * Checks op.requires, then calls fn with only the adapters the operation's context declared.
   * While fn runs, `currentAdapterSet()` returns the same set.
   */
  operation<R>(caller: Caller, op: OperationRef, fn: (adapters: AdapterSet) => Promise<R>): Promise<R>;
  /**
   * Tells if the caller may answer a wait that has this rule. `starter` is the account
   * that started the run. Call it inside a scope. A refusal writes no log entry,
   * because the caller of `mayAnswer` gives the error.
   */
  mayAnswer(caller: Caller, rule: AnswerRule, starter: AccountId): Promise<boolean>;
  /** For GET /v1/me and the console. */
  explain(caller: Caller): Promise<Explanation>;
  roles(): ReadonlyMap<string, RoleDefinition>;
  /** For the data sources of the console's Connections page: each data and storage adapter and whether it is reachable. */
  connections(): ConnectionInfo[];
  /**
   * For the page of one data source in the console. It also reads the grants from the source, for a limited time.
   * @throws {ZelkovaError} with the code `not_found` for a name that no adapter has.
   */
  connectionDetails(adapter: string): Promise<ConnectionDetails>;
  store: StoreContribution;
}

/** Access management that `createAccess` started. */
export interface RunningAccess extends AccessManagement {
  /**
   * The names of the adapters whose database lacks a migration. An unavailable adapter
   * counts if its last open failed with the reason `pending_migrations`. An open adapter
   * counts while its `pendingMigrations()` is not empty. `/readyz` reads it.
   */
  pendingMigrations(): string[];
  /** Closes each adapter instance that startup opened. Used at shutdown. */
  close(): Promise<void>;
}
