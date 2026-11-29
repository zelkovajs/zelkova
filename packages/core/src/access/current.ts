import { AsyncLocalStorage } from 'node:async_hooks';

import { ZelkovaError } from '../contracts/index.js';

import type { AdapterSet } from './types.js';

/** The `AdapterSet` of one call of `operation()`. `open` becomes false when the call ends. */
interface OperationFrame {
  adapters: AdapterSet;
  open: boolean;
}

// One storage for the process. A data client holds no reference to access
// management, so it finds the current operation through this storage only.
const storage = new AsyncLocalStorage<OperationFrame>();

/**
 * Runs `fn` with `adapters` as the `AdapterSet` of the current operation. An inner
 * operation replaces the set until it ends. When `fn` settles, the set closes, so
 * code that `fn` started and that runs later cannot use it.
 */
export async function withAdapterSet<R>(adapters: AdapterSet, fn: (adapters: AdapterSet) => Promise<R>): Promise<R> {
  const frame: OperationFrame = { adapters, open: true };
  try {
    return await storage.run(frame, () => fn(adapters));
  } finally {
    frame.open = false;
  }
}

/**
 * Returns the `AdapterSet` of the current operation. The set holds only the
 * adapters that the context of the operation declared. The data clients that
 * `@DataSource` injects call this function.
 * @throws {ZelkovaError} with the code `internal` outside an operation, or after
 *   the operation ended.
 */
export function currentAdapterSet(): AdapterSet {
  const frame = storage.getStore();
  if (frame === undefined || !frame.open) {
    throw new ZelkovaError(
      'internal',
      'Code called a data client outside an operation. Call a data client only from an operation of its data context.',
    );
  }
  return frame.adapters;
}
