import { createHash, createHmac } from 'node:crypto';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserAdapterSettings, BrowserWorker } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';

/** The filter proxy of the browser worker, as the browser in the worker container reaches it. */
export const WORKER_PROXY_SERVER = 'http://127.0.0.1:3128';

/**
 * The longest time of one connect to the worker, and of one wait for a new context, when
 * the core sends no `browser.workerConnectTimeout`.
 */
export const CONNECT_TIMEOUT_MS = 30_000;

/** The `proxy` option of a Playwright browser context. */
export interface WorkerProxy {
  server: string;
  username: string;
  password: string;
  bypass: string;
}

/**
 * The `proxy` option for a browser context on the browser worker. The filter proxy of
 * the worker then passes on only the requests to the allowed origins. The user name
 * is the list of the origins as base64url JSON. The password is an HMAC-SHA256 of the
 * user name with the worker secret, so a page cannot choose its own list.
 * `bypass: '<-loopback>'` sends each request to `127.0.0.1` through the proxy too.
 */
export function workerProxy(origins: readonly string[], secret: string, server: string = WORKER_PROXY_SERVER): WorkerProxy {
  const username = Buffer.from(JSON.stringify(origins)).toString('base64url');
  const password = createHmac('sha256', secret).update(username).digest('base64url');
  return { server, username, password, bypass: '<-loopback>' };
}

/** One call on the shared connection: an operation, a session check or a login view. */
export interface WorkerHold {
  /** The browser of the call. The call keeps this connection until `end`, also after a newer connection opens. */
  browser(): Promise<Browser>;
  /** Leaves the connection of the call, and gives the browser of a new connection. */
  reconnect(): Promise<Browser>;
  /** Ends the call. */
  end(): void;
}

/** One use of the shared connection to a browser worker. */
export interface WorkerUse {
  /** The browser of the current connection, without a call. The first use connects. */
  browser(): Promise<Browser>;
  /**
   * Starts one call. With `workerIdleTimeoutMs`, the connection closes after that time
   * with no call. With `workerMaxAgeMs`, a new call after that age gets a new connection.
   */
  hold(): WorkerHold;
  /** Ends this use. The last use of a worker closes each of its connections. */
  release(): Promise<void>;
}

/** One WebSocket to the worker. */
interface Connection {
  browser: Promise<Browser>;
  /** The start of the connect, in `Date.now()` milliseconds. */
  since: number;
  /** The calls on this connection. */
  calls: number;
}

interface SharedConnection {
  /** The connection for a new call. */
  current: Connection | null;
  /** Each connection that is not closed: the current one, and older ones with calls. */
  open: Set<Connection>;
  users: number;
  calls: number;
  idle: ReturnType<typeof setTimeout> | null;
}

// One connection for each worker URL and secret in the process. The adapters of an
// instance share it.
// After browser.workerMaxAge, a new connection replaces it, and the old one closes
// after its last call. So for a short time, two connections can be open (#807).
const connections = new Map<string, SharedConnection>();

/** Closes the connection. A new call never gets it, because it is no longer the current one. */
function close(entry: SharedConnection, connection: Connection): Promise<void> {
  if (entry.current === connection) entry.current = null;
  if (!entry.open.delete(connection)) return Promise.resolve();
  return connection.browser.then(
    (browser) => browser.close(),
    () => {},
  );
}

/**
 * Starts one use of the connection to the worker. `settings` holds the times of the
 * worker connection. An older core does not send them: the connect then waits 30 s,
 * and the connection stays open.
 */
export function useWorker(worker: BrowserWorker, settings: Partial<BrowserAdapterSettings> = {}): WorkerUse {
  const key = `${worker.url}\n${createHash('sha256').update(worker.secret).digest('hex')}`;
  let shared = connections.get(key);
  if (shared === undefined) {
    shared = { current: null, open: new Set(), users: 0, calls: 0, idle: null };
    connections.set(key, shared);
  }
  const entry = shared;
  entry.users += 1;
  let released = false;

  const aged = (connection: Connection): boolean => settings.workerMaxAgeMs !== undefined && Date.now() - connection.since >= settings.workerMaxAgeMs;

  /** The current connection. It connects when there is none. */
  const current = (): Connection => {
    if (entry.current !== null) return entry.current;
    const connection: Connection = { browser: connectWorker(worker, settings.workerConnectTimeoutMs ?? CONNECT_TIMEOUT_MS), since: Date.now(), calls: 0 };
    entry.current = connection;
    entry.open.add(connection);
    // At the disconnect, the adapter drops the connection and connects again at the next call.
    const drop = (): void => {
      if (entry.current === connection) entry.current = null;
      entry.open.delete(connection);
    };
    connection.browser.then((browser) => browser.on('disconnected', drop), drop);
    return connection;
  };

  return {
    browser: () => current().browser,
    hold() {
      entry.calls += 1;
      if (entry.idle !== null) clearTimeout(entry.idle);
      entry.idle = null;
      let held: Connection | null = null;
      let ended = false;
      const leave = (): void => {
        const connection = held;
        held = null;
        if (connection === null) return;
        connection.calls -= 1;
        // An old connection closes after its last call.
        if (connection.calls === 0 && (connection !== entry.current || aged(connection))) void close(entry, connection);
      };
      const join = (): Promise<Browser> => {
        if (entry.current !== null && aged(entry.current)) {
          const old = entry.current;
          entry.current = null;
          if (old.calls === 0) void close(entry, old);
        }
        held = current();
        held.calls += 1;
        return held.browser;
      };
      return {
        browser: () => held?.browser ?? join(),
        reconnect() {
          // The browser of the call lost its connection, so no new call gets it.
          if (held !== null && entry.current === held) entry.current = null;
          leave();
          return join();
        },
        end() {
          if (ended) return;
          ended = true;
          leave();
          entry.calls -= 1;
          const idleMs = settings.workerIdleTimeoutMs;
          if (entry.calls > 0 || idleMs === undefined || entry.current === null) return;
          const idle = entry.current;
          // A Node.js timer fires at once above 2^31 - 1 ms, so a longer idle time waits that long.
          entry.idle = setTimeout(
            () => {
              entry.idle = null;
              void close(entry, idle);
            },
            Math.min(idleMs, 2 ** 31 - 1),
          );
          // The timer does not keep the process alive.
          entry.idle.unref();
        },
      };
    },
    async release() {
      if (released) return;
      released = true;
      entry.users -= 1;
      if (entry.users > 0) return;
      if (entry.idle !== null) clearTimeout(entry.idle);
      entry.idle = null;
      if (connections.get(key) === entry) connections.delete(key);
      await Promise.all([...entry.open].map((connection) => close(entry, connection)));
    },
  };
}

/**
 * Connects to the worker with the secret.
 * @throws {ZelkovaError} `source_unavailable` with `details.reason = 'connection_failed'`.
 *   For a refused connect, `details.status` is `401` (a wrong secret) or `428` (a
 *   different minor version of Playwright). No error holds the secret.
 */
async function connectWorker(worker: BrowserWorker, timeout: number): Promise<Browser> {
  try {
    return await chromium.connect(worker.url, { headers: { Authorization: `Bearer ${worker.secret}` }, timeout });
  } catch (error) {
    // TEMPORARY (#878): show the Playwright error in the CI log. Remove before the merge.
    if (process.env['ZELKOVA_DEBUG_878'] === '1') console.error('DEBUG 878 connect error:', error);
    const status = /\b(401|428)\b/.exec(error instanceof Error ? error.message : '')?.[1];
    if (status !== undefined) {
      throw new ZelkovaError('source_unavailable', `The browser worker of browser.workerUrl refused the connection with the status ${status}.`, {
        reason: 'connection_failed',
        status: Number(status),
      });
    }
    throw new ZelkovaError('source_unavailable', 'The browser adapter cannot connect to the browser worker of browser.workerUrl.', {
      reason: 'connection_failed',
    });
  }
}
