import type { AccessCheck, AccountId, Caller, ErrorCode, Permission, Timestamp } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

// The types in this file are copied from SPECS.md, section "Access management", part
// "2. Public interface". `ConnectionBinding.kind` and `close` on `RunningAccess` are
// additions.

export type RoleDefinition = readonly Permission[] | { description?: string; grants: readonly Permission[] };

/** Supplied by the runtime registry at startup: every permission a workflow, tool, operation, or model declares. */
export interface DeclaredPermissions {
  all(): ReadonlyMap<Permission, readonly string[]>; // e.g. 'crm:read' -> ['tool:crm-search', 'operation:crm.findAccounts']
}

/** How an outbound adapter is bound to its connection credential. The adapters spec defines the instance itself. */
export interface ConnectionBinding {
  adapter: string;                   // e.g. 'crm-db'
  /**
   * The adapter kind, for example 'postgres'. `connections()` returns it. The spec
   * names it in `connections()` but not here, so this field is an addition.
   */
  kind: string;
  secret: string | null;             // e.g. 'connection.crm-db'; null when the system needs no credential
  open(credential: string | null): Promise<unknown>;
  close(instance: unknown): Promise<void>;
}

export interface OperationRef {
  context: string;                   // e.g. 'crm'
  operation: string;                 // e.g. 'findAccounts'
  requires: readonly Permission[];
  adapters: readonly string[];       // the adapters the context declared
}

export interface AdapterSet { get<T>(adapter: string): T }

export interface ConnectionInfo {
  adapter: string;
  kind: string;
  secret: string | null;
  status: 'available' | 'unavailable';
  lastErrorCode: ErrorCode | null;
  lastErrorAt: Timestamp | null;
}

export interface Explanation {
  permissions: Permission[];
  fromRoles: Record<string, Permission[]>;
  narrowedByGrant: boolean;
  sessionOnlyRemoved: Permission[];  // zelkova: permissions withheld because the caller has no session
  ignoredRoles: string[];            // assigned roles the roles file no longer defines
}

/** Matches run_waits.answerable_by. */
export type AnswerRule =
  ({ starter: true } | { permission: Permission; excludeStarter?: boolean })
  & { humanOnly?: boolean }; // set by the runtime on every approval wait for an action tool

export interface AccessManagement extends AccessCheck {
  /**
   * Resolves if the caller holds every permission. `attempt` names what the caller
   * tried, for the `access.denied` entry, for example 'tool:crm-search'. The spec
   * does not name `options`, so it is an addition.
   */
  require(caller: Caller, permissions: readonly Permission[], options?: { attempt?: string }): Promise<void>;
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
  /** For the console's Adapters page: each data and storage adapter and whether it is reachable. */
  connections(): ConnectionInfo[];
  store: StoreContribution;
}

/** Access management that `createAccess` started. */
export interface RunningAccess extends AccessManagement {
  /** Closes each adapter instance that startup opened. Used at shutdown. */
  close(): Promise<void>;
}
