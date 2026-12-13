import { AsyncLocalStorage } from 'node:async_hooks';

import type { AccountId, RequestId, RunId } from '../contracts/index.js';

/** The IDs that the logger puts in an entry that leaves them out. */
export interface LogScope {
  requestId?: RequestId;
  runId?: RunId;
  /** The workflow of the run. The runtime sets it with `runId`. */
  workflow?: string;
  accountId?: AccountId;
}

const storage = new AsyncLocalStorage<LogScope>();

/**
 * Runs `fn` in a log scope. Each entry that `fn` writes, directly or through a
 * callee, gets the IDs of the scope that it leaves out. An inner scope keeps
 * the IDs of the outer scope that it does not set.
 *
 * The entry points open a request scope, and the runtime opens a run scope.
 */
export function withLogScope<T>(scope: LogScope, fn: () => T): T {
  const outer = storage.getStore();
  return storage.run({ ...outer, ...definedOnly(scope) }, fn);
}

/** The current log scope, or `undefined` outside a scope. */
export function currentLogScope(): LogScope | undefined {
  return storage.getStore();
}

function definedOnly(scope: LogScope): LogScope {
  const result: LogScope = {};
  if (scope.requestId !== undefined) result.requestId = scope.requestId;
  if (scope.runId !== undefined) result.runId = scope.runId;
  if (scope.workflow !== undefined) result.workflow = scope.workflow;
  if (scope.accountId !== undefined) result.accountId = scope.accountId;
  return result;
}
