import { sql } from 'kysely';

import { ZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Clock, IdGenerator, OutputLine, Timer } from '../contracts/index.js';
import { advisoryLockKey } from '../store/index.js';
import type { Listener, StoreConnection, SystemStore } from '../store/index.js';

import type { BrowserSettings } from './settings.js';
import type { BrowserLease } from '@zelkovajs/adapter-kit/contracts';

// The context limit and its queue of SPECS.md, section "Browser connections", part
// "4. Behavior". A lease is a row of `browser_leases`. The advisory lock of the
// connection makes the count and the insert one step across all instances.

/** The channel of the `NOTIFY` that `release` sends, with the connection name. */
export const LEASES_CHANNEL = 'zelkova_browser_leases';
/** The longest wait between two tries of a lease. A `NOTIFY` ends the wait earlier. */
export const LEASE_RETRY_MS = 1_000;

export type LeasePurpose = 'operation' | 'check' | 'login-view';

/** Who holds a lease, for the row. */
export interface LeaseHolder {
  runId?: string;
  /** The person of a login view or an upload. */
  accountId?: AccountId;
}

export interface LeaseOptions {
  store: Pick<SystemStore, 'transaction' | 'db'>;
  /** The listener of `NOTIFY`. Without it, a waiting lease tries again each second. */
  connection?: Pick<StoreConnection, 'listen'>;
  settings: BrowserSettings;
  instanceId: string;
  /** The `maxContexts` of a declared connection. */
  limitOf(name: string): number;
  clock: Clock;
  ids: IdGenerator;
  out: OutputLine;
}

export interface Leases {
  /**
   * Waits for a free context of the connection, and then takes it. While a `login-view`
   * lease of the connection is live, the wait lasts up to `browser.loginViewTimeout`.
   * With `failOnView`, the lease does not wait for a login view: it fails at once.
   * @throws {ZelkovaError} `source_unavailable` with `details.reason = 'context_limit'`
   *   after the wait, `conflict` with `details.reason = 'busy'` for a second login
   *   view, or the reason of the signal after an abort.
   */
  acquire(name: string, purpose: LeasePurpose, signal: AbortSignal, holder?: LeaseHolder, wait?: { failOnView?: boolean }): Promise<BrowserLease>;
  /** Starts to listen for `NOTIFY`. */
  start(): Promise<void>;
  /** Releases each lease of this instance, and stops the listener. */
  close(): Promise<void>;
}

export function createLeases(options: LeaseOptions): Leases {
  const { store, settings, clock, out } = options;
  /** The wake function of each waiting lease, by connection. */
  const waiters = new Map<string, Set<() => void>>();
  /** The release function of each lease of this instance. */
  const held = new Set<() => Promise<void>>();
  let listener: Listener | null = null;
  let closed = false;

  const wake = (name: string): void => {
    for (const done of [...(waiters.get(name) ?? [])]) done();
  };

  /** Waits up to `ms`, or until a release of the connection. Rejects with the reason of the signal. */
  const pause = (name: string, ms: number, signal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const set = waiters.get(name) ?? new Set<() => void>();
      waiters.set(name, set);
      let timer: Timer | null = null;
      const end = (): void => {
        timer?.cancel();
        set.delete(done);
        if (set.size === 0) waiters.delete(name);
        signal.removeEventListener('abort', onAbort);
      };
      const done = (): void => {
        end();
        resolve();
      };
      const onAbort = (): void => {
        end();
        reject(signal.reason);
      };
      set.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = clock.setTimeout(done, ms);
    });

  /** One try in one transaction. Gives the lease ID, or whether a login view is open. */
  const tryInsert = async (name: string, purpose: LeasePurpose, holder: LeaseHolder): Promise<{ id: string } | { viewOpen: boolean }> =>
    store.transaction(async (tx) => {
      await sql`select pg_advisory_xact_lock(${advisoryLockKey(`zelkova.browser.lease.${name}`)}::bigint)`.execute(tx);
      const now = clock.now();
      await tx.deleteFrom('browser_leases').where('connection', '=', name).where('expires_at', '<=', now).execute();
      const live = await tx.selectFrom('browser_leases').select(['purpose', 'account_id']).where('connection', '=', name).execute();
      const view = live.find((lease) => lease.purpose === 'login-view');
      if (purpose === 'login-view' && view !== undefined) {
        throw new ZelkovaError('conflict', 'A different person has the login view of this connection open.', {
          reason: 'busy',
          connection: name,
          accountId: view.account_id,
        });
      }
      if (live.length >= options.limitOf(name)) return { viewOpen: view !== undefined };
      const id = options.ids('blz');
      await tx
        .insertInto('browser_leases')
        .values({
          id,
          connection: name,
          purpose,
          instance_id: options.instanceId,
          run_id: holder.runId ?? null,
          account_id: holder.accountId ?? null,
          expires_at: new Date(now.getTime() + settings.leaseTtlMs),
        })
        .execute();
      return { id };
    });

  /** Renews the lease every `browser.leaseTtl / 3` until `release`. */
  const holdLease = (name: string, id: string): BrowserLease => {
    let timer: Timer | null = null;
    let released: Promise<void> | null = null;
    const renew = (): void => {
      timer = clock.setTimeout(() => {
        const expiresAt = new Date(clock.now().getTime() + settings.leaseTtlMs);
        store.db
          .updateTable('browser_leases')
          .set({ expires_at: expiresAt })
          .where('id', '=', id)
          .executeTakeFirst()
          .then(
            (result) => {
              // A lease that a different instance deleted after its expiry stays gone.
              if (released === null && Number(result.numUpdatedRows) > 0) renew();
            },
            (error: unknown) => {
              writeLine(out, 'browser', 'warn', 'The browser module did not renew a lease. It tries again.', {
                connection: name,
                error: (error as Error).message,
              });
              if (released === null) renew();
            },
          );
      }, Math.floor(settings.leaseTtlMs / 3));
    };
    const release = (): Promise<void> => {
      released ??= (async () => {
        timer?.cancel();
        held.delete(release);
        await store.transaction(async (tx) => {
          await tx.deleteFrom('browser_leases').where('id', '=', id).execute();
          await sql`select pg_notify(${LEASES_CHANNEL}, ${name})`.execute(tx);
        });
        wake(name);
      })();
      return released;
    };
    held.add(release);
    renew();
    return { release };
  };

  return {
    async acquire(name, purpose, signal, holder = {}, wait = {}) {
      const started = clock.now().getTime();
      for (;;) {
        signal.throwIfAborted();
        if (closed) throw new ZelkovaError('source_unavailable', 'The browser module stopped.', { reason: 'context_limit', connection: name });
        const result = await tryInsert(name, purpose, holder);
        if ('id' in result) return holdLease(name, result.id);
        if (result.viewOpen && wait.failOnView === true) {
          throw new ZelkovaError('source_unavailable', 'A person has the login view of the connection open. Send the session again after the login view ends.', {
            reason: 'context_limit',
            connection: name,
          });
        }
        const limit = result.viewOpen ? settings.loginViewTimeoutMs : settings.queueTimeoutMs;
        const left = started + limit - clock.now().getTime();
        if (left <= 0) {
          throw new ZelkovaError('source_unavailable', 'No browser context of the connection became free in time.', {
            reason: 'context_limit',
            connection: name,
          });
        }
        await pause(name, Math.min(LEASE_RETRY_MS, left), signal);
      }
    },

    async start() {
      if (options.connection === undefined) return;
      try {
        listener = await options.connection.listen(LEASES_CHANNEL, {
          onNotify: wake,
          onLost: () => {
            listener = null;
            writeLine(out, 'browser', 'warn', 'The browser module lost its listener of the leases. A waiting lease tries again each second.');
          },
        });
      } catch (error) {
        writeLine(out, 'browser', 'warn', 'The browser module cannot listen for the leases. A waiting lease tries again each second.', {
          error: (error as Error).message,
        });
      }
    },

    async close() {
      closed = true;
      for (const name of [...waiters.keys()]) wake(name);
      await Promise.allSettled([...held].map((release) => release()));
      await listener?.close().catch(() => {});
      listener = null;
    },
  };
}
