import { isBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';

import type { Configuration, Environment } from './config.js';

// The settings of the browser worker. SPECS.md, section "Browser connections", part
// "6. Configuration", states them. The browser module of #409 gives the URL and the
// secret to each browser adapter.

/** The bootstrap variable of the worker secret. */
export const BROWSER_WORKER_SECRET = 'ZELKOVA_BROWSER_WORKER_SECRET';

/**
 * The checks of startup step 1 on the worker secret. `browser.workerUrl` needs the
 * secret, and the secret must be 32 bytes as hex. No problem holds the secret.
 * @returns each problem, or an empty list.
 */
export function browserWorkerProblems(config: Configuration, env: Environment): string[] {
  const secret = env[BROWSER_WORKER_SECRET];
  if (secret === undefined || secret === '') {
    return config.values.browser.workerUrl === undefined
      ? []
      : [`The setting browser.workerUrl needs the variable ${BROWSER_WORKER_SECRET}, the secret of the browser worker.`];
  }
  return /^[0-9a-f]{64}$/i.test(secret) ? [] : [`The variable ${BROWSER_WORKER_SECRET} must hold 32 random bytes as hex (64 characters).`];
}

/**
 * A loopback host keeps the traffic on one computer.
 * @param host the `hostname` of a `URL`. `URL` writes each IPv4 form as four decimal
 *   numbers, and each name in lower case.
 */
export function isLoopbackHost(host: string): boolean {
  return host === '[::1]' || host === 'localhost' || host.endsWith('.localhost') || /^127(\.\d+){3}$/.test(host);
}

/**
 * The gate of the browser worker has no TLS. So a `ws:` URL sends the worker secret
 * and each session in clear text. A loopback host keeps them on one computer.
 * @returns the warning of startup step 1, or `undefined` for a URL that needs none.
 */
export function browserWorkerWarning(config: Configuration): string | undefined {
  const workerUrl = config.values.browser.workerUrl;
  if (workerUrl === undefined) return undefined;
  const url = new URL(workerUrl);
  if (url.protocol !== 'ws:' || isLoopbackHost(url.hostname)) return undefined;
  return 'The setting browser.workerUrl is a ws: URL, so the worker secret and each session go to the browser worker in clear text. This is safe only on a private network that no other host or tenant shares, for example the container network of one host. On each other network, use a wss: URL through a proxy that ends TLS in front of the worker.';
}

/**
 * The check of startup step 2: an application with a browser adapter needs
 * `browser.workerUrl`. `zelkova dev` sets it for its local worker.
 * @returns each problem, or an empty list.
 */
export function browserAdapterProblems(adapters: Readonly<Record<string, ConfiguredAdapter>>, config: Configuration): string[] {
  if (config.values.browser.workerUrl !== undefined) return [];
  return Object.entries(adapters)
    .filter(([, configured]) => typeof configured?.adapter === 'function' && isBrowserAdapter(configured.adapter))
    .map(
      ([name]) =>
        `The browser adapter "${name}" needs the setting browser.workerUrl, the URL of the browser worker. zelkova dev starts a local worker at its start. Restart zelkova dev after you add a browser adapter.`,
    );
}
