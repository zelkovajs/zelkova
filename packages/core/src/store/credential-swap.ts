import { createHash } from 'node:crypto';

import type { Clock, Timer } from '../contracts/index.js';

import type { SecretStore } from './types.js';

/** An instance that opens with a credential and closes. A data adapter and a model adapter satisfy it. */
export interface CredentialInstance {
  open(credential: string | null): Promise<void>;
  close(): Promise<void>;
}

/** The use of an instance by one call. Release it when the call ends. */
export interface CredentialLease<T> {
  readonly instance: T;
  release(): void;
}

/** What went wrong: the secret did not read, the instance did not open, or an old instance did not close. */
export type CredentialFailureStage = 'secret' | 'open' | 'close';

export interface CredentialSwapOptions<T extends CredentialInstance> {
  /** The name of the stored secret, or `undefined` if the instance opens without a credential. */
  secret: string | undefined;
  secrets: Pick<SecretStore, 'use'>;
  /** Makes a fresh instance. The swap calls `open` on it. */
  create: () => T;
  /** The longest time an old instance stays open for its running calls, after a swap. */
  drainTimeoutMs: number;
  clock: Clock;
  /**
   * The longest time to wait for the first open. After this time, `openCredentialSwap`
   * returns with no instance, and the open continues in the background. The default is
   * no limit.
   */
  firstOpenWaitMs?: number;
  /**
   * The wait before the next try of a failed open. It takes the number of failed opens in
   * a row, from 1. Without it, a failed open waits for the next `replace`. A failed read
   * of the secret gets no retry. A `replace` and `close` stop the retries.
   */
  openRetryDelayMs?: (failures: number) => number;
  /**
   * Receives each failure. `replacing` is false at the first open. The error can hold
   * the credential or a vendor reply, so do not write its message.
   */
  onFailure?: (stage: CredentialFailureStage, error: unknown, replacing: boolean) => void;
}

/**
 * One instance that a stored secret opens. When the secret changes, `replace` opens a
 * fresh instance with the new value, and later calls get the fresh instance. Each call
 * that holds a lease on the old instance finishes on it. The old instance closes when
 * its last lease ends, or after the drain timeout.
 *
 * Access management has the same rule for the data adapters, so this type belongs to
 * the store, which owns the secrets.
 */
export interface CredentialSwap<T extends CredentialInstance> {
  /** True if an instance is open. */
  readonly available: boolean;
  /** The open instance, or `undefined`. A call that uses the instance takes a lease instead. */
  current(): T | undefined;
  /** A lease on the open instance, or `undefined` if no instance is open. */
  acquire(): CredentialLease<T> | undefined;
  /**
   * Reads the secret again. If the value changed, opens a fresh instance and starts the
   * drain of the old one. If the read or the open fails, the old instance stays in use.
   */
  replace(): Promise<void>;
  /**
   * Closes each instance at once, also an instance with running calls. Used at shutdown.
   * It does not wait for an open that runs. That open closes its instance when it ends.
   */
  close(): Promise<void>;
}

interface Entry<T> {
  instance: T;
  /** The SHA-256 of the credential. The swap keeps no copy of the value itself. */
  digest: string;
  leases: number;
  draining: boolean;
  closed: boolean;
  timer: Timer | undefined;
}

/**
 * Opens the first instance, and returns the swap. A missing secret or a failed open
 * goes to `onFailure`, and the swap then has no instance until a `replace` succeeds.
 * With `firstOpenWaitMs`, the swap can return before the first open ends. It then has
 * no instance until that open ends.
 */
export async function openCredentialSwap<T extends CredentialInstance>(options: CredentialSwapOptions<T>): Promise<CredentialSwap<T>> {
  const { secret, secrets, create, drainTimeoutMs, clock } = options;
  let current: Entry<T> | undefined;
  const draining = new Set<Entry<T>>();
  let closed = false;
  let running: Promise<void> | undefined;
  let again = false;
  // The retry of a failed open, and the number of failed opens in a row.
  let retry: Timer | undefined;
  let failures = 0;

  const report = (stage: CredentialFailureStage, error: unknown, replacing: boolean): void => {
    try {
      options.onFailure?.(stage, error, replacing);
    } catch {
      // A failure report must not stop the swap.
    }
  };

  const closeEntry = async (entry: Entry<T>): Promise<void> => {
    if (entry.closed) return;
    entry.closed = true;
    entry.timer?.cancel();
    entry.timer = undefined;
    draining.delete(entry);
    try {
      await entry.instance.close();
    } catch (error) {
      report('close', error, true);
    }
  };

  const drain = (entry: Entry<T>): void => {
    entry.draining = true;
    draining.add(entry);
    if (entry.leases === 0) {
      void closeEntry(entry);
      return;
    }
    entry.timer = clock.setTimeout(() => void closeEntry(entry), drainTimeoutMs);
  };

  /** Reads the secret and opens a fresh instance. Returns `undefined` or `'failed'` after a failure. */
  const openFresh = async (replacing: boolean, skipDigest?: string): Promise<Entry<T> | 'same' | 'failed' | undefined> => {
    let credential: string | null;
    try {
      credential = secret === undefined ? null : await secrets.use(secret);
    } catch (error) {
      report('secret', error, replacing);
      return undefined;
    }
    // close() does not wait for an open that runs, so a read that ends after close() opens nothing.
    if (closed) return undefined;
    const digest = createHash('sha256').update(credential ?? '').digest('hex');
    if (digest === skipDigest) return 'same';
    let instance: T | undefined;
    try {
      instance = create();
      await instance.open(credential);
    } catch (error) {
      report('open', error, replacing);
      // The instance possibly opened in part. Its close can fail, and the swap ignores that.
      await Promise.resolve()
        .then(() => instance?.close())
        .catch(() => {});
      return 'failed';
    }
    return { instance: instance!, digest, leases: 0, draining: false, closed: false, timer: undefined };
  };

  // False until the first open ends. `onFailure` gets it as `replacing`.
  let attempted = false;
  /** Returns true if the open failed. */
  const swapOnce = async (): Promise<boolean> => {
    const fresh = await openFresh(attempted, current?.digest);
    attempted = true;
    if (fresh === 'failed') return true;
    if (fresh === undefined || fresh === 'same') return false;
    if (closed) {
      await closeEntry(fresh);
      return false;
    }
    const old = current;
    current = fresh;
    if (old !== undefined) drain(old);
    return false;
  };

  const run = (): Promise<void> => {
    if (closed) return Promise.resolve();
    // Two changes can arrive close together. The second change waits, and then it reads the latest value.
    if (running !== undefined) {
      again = true;
      return running;
    }
    retry?.cancel();
    retry = undefined;
    running = (async () => {
      let failed: boolean;
      do {
        again = false;
        failed = await swapOnce();
      } while (again && !closed);
      failures = failed ? failures + 1 : 0;
      const delayMs = options.openRetryDelayMs;
      if (failed && delayMs !== undefined && !closed) retry = clock.setTimeout(() => void run(), delayMs(failures));
    })().finally(() => {
      running = undefined;
    });
    return running;
  };

  const first = run();
  const waitMs = options.firstOpenWaitMs;
  if (waitMs === undefined) {
    await first;
  } else {
    let timer: Timer | undefined;
    await Promise.race([first, new Promise<void>((resolve) => (timer = clock.setTimeout(resolve, waitMs)))]);
    timer?.cancel();
  }

  return {
    get available() {
      return !closed && current !== undefined;
    },

    current: () => (closed ? undefined : current?.instance),

    acquire() {
      if (closed || current === undefined) return undefined;
      const entry = current;
      entry.leases += 1;
      let released = false;
      return {
        instance: entry.instance,
        release() {
          if (released) return;
          released = true;
          entry.leases -= 1;
          if (entry.draining && entry.leases === 0) void closeEntry(entry);
        },
      };
    },

    replace() {
      // A new value starts a new count of failed opens.
      failures = 0;
      return run();
    },

    async close() {
      if (closed) return;
      closed = true;
      retry?.cancel();
      retry = undefined;
      // An open to a host that gives no answer can run until its connection timeout, so
      // the close does not wait for it. `swapOnce` closes the instance of that open (#690).
      const entries = [...draining];
      if (current !== undefined) entries.push(current);
      current = undefined;
      await Promise.all(entries.map((entry) => closeEntry(entry)));
    },
  };
}
