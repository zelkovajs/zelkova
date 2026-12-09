import { createHash, createHmac } from 'node:crypto';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserWorker } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';

/** The filter proxy of the browser worker, as the browser in the worker container reaches it. */
export const WORKER_PROXY_SERVER = 'http://127.0.0.1:3128';

/** The longest time of one connect to the worker. */
const CONNECT_TIMEOUT_MS = 30_000;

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

/** One use of the shared connection to a browser worker. */
export interface WorkerUse {
  /** The browser of the worker. The first call connects, and a call after a disconnect connects again. */
  browser(): Promise<Browser>;
  /** Ends this use. The last use of a worker closes the connection. */
  release(): Promise<void>;
}

interface SharedConnection {
  browser: Promise<Browser> | null;
  users: number;
}

// One connection for each worker URL and secret in the process. The adapters of an
// instance share it, as SPECS.md, section "Browser connections", part 4, states.
const connections = new Map<string, SharedConnection>();

/** Starts one use of the connection to the worker. */
export function useWorker(worker: BrowserWorker): WorkerUse {
  const key = `${worker.url}\n${createHash('sha256').update(worker.secret).digest('hex')}`;
  let shared = connections.get(key);
  if (shared === undefined) {
    shared = { browser: null, users: 0 };
    connections.set(key, shared);
  }
  const entry = shared;
  entry.users += 1;
  let released = false;
  return {
    browser() {
      if (entry.browser !== null) return entry.browser;
      const pending = connectWorker(worker);
      entry.browser = pending;
      const drop = (): void => {
        if (entry.browser === pending) entry.browser = null;
      };
      // At the disconnect, the adapter drops the browser and connects again at the next call.
      pending.then((browser) => browser.on('disconnected', drop), drop);
      return pending;
    },
    async release() {
      if (released) return;
      released = true;
      entry.users -= 1;
      if (entry.users > 0) return;
      if (connections.get(key) === entry) connections.delete(key);
      const pending = entry.browser;
      entry.browser = null;
      await pending?.then(
        (browser) => browser.close(),
        () => {},
      );
    },
  };
}

/**
 * Connects to the worker with the secret.
 * @throws {ZelkovaError} `source_unavailable` with `details.reason = 'connection_failed'`.
 *   For a refused connect, `details.status` is `401` (a wrong secret) or `428` (a
 *   different minor version of Playwright). No error holds the secret.
 */
async function connectWorker(worker: BrowserWorker): Promise<Browser> {
  try {
    return await chromium.connect(worker.url, { headers: { Authorization: `Bearer ${worker.secret}` }, timeout: CONNECT_TIMEOUT_MS });
  } catch (error) {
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
