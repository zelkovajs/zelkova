import { AsyncLocalStorage } from 'node:async_hooks';

import { ZelkovaError } from '../contracts/index.js';
import type { AccountId, Caller, RunId } from '../contracts/index.js';

/**
 * The call scope of one tool call. The tools module opens it around the handler of a
 * tool. An operation proxy works only inside a call scope, and reads the caller and
 * the effect of the tool from it.
 */
export interface CallScope {
  /** The name of the tool. */
  readonly tool: string;
  /** The effect of the tool. A `read` scope refuses each write operation. */
  readonly effect: 'read' | 'action';
  readonly caller: Caller;
  readonly runId: RunId;
  readonly accountId: AccountId;
  readonly signal: AbortSignal;
  /** The key of the enclosing step, plus ':' and the tool name. */
  readonly idempotencyKey: string;
}

/** The state of one call of an operation. The data clients read it. */
export interface OperationFrame {
  readonly context: string;
  readonly operation: string;
  readonly onSourceFailure: 'fail' | 'partial';
  readonly scope: CallScope;
  /** The adapters that failed in a `partial` operation. */
  readonly unavailable: Set<string>;
  /** The adapters that access management marked unavailable before a `partial` operation started. */
  readonly skipped: ReadonlySet<string>;
  /** False after the operation ended. */
  open: boolean;
}

const calls = new AsyncLocalStorage<CallScope>();
const operations = new AsyncLocalStorage<OperationFrame | undefined>();

/** Runs `fn` in the call scope of a tool. A new call scope ends the operation frame of an outer call. */
export function withCallScope<R>(scope: CallScope, fn: () => Promise<R>): Promise<R> {
  return calls.run(scope, () => operations.run(undefined, fn));
}

/** The call scope of the current tool call, or `undefined` outside a tool call. */
export function currentCallScope(): CallScope | undefined {
  return calls.getStore();
}

/** Runs `fn` in the frame of one operation call. When `fn` settles, the frame closes. */
export async function withOperationFrame<R>(frame: OperationFrame, fn: () => Promise<R>): Promise<R> {
  try {
    return await operations.run(frame, fn);
  } finally {
    frame.open = false;
  }
}

/**
 * The frame of the current operation.
 * @throws {ZelkovaError} with the code `internal` outside an operation, or after the operation ended.
 */
export function currentOperationFrame(): OperationFrame {
  const frame = operations.getStore();
  if (frame === undefined || !frame.open) {
    throw new ZelkovaError(
      'internal',
      'Code called a data client outside an operation. Call a data client only from an operation of its data context.',
    );
  }
  return frame;
}

/** The frame of the current operation, or `undefined` outside an operation. */
export function peekOperationFrame(): OperationFrame | undefined {
  const frame = operations.getStore();
  return frame?.open === true ? frame : undefined;
}
