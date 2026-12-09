import { createHmac } from 'node:crypto';

/** The filter proxy of the browser worker, as the browser in the worker container reaches it. */
export const WORKER_PROXY_SERVER = 'http://127.0.0.1:3128';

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
