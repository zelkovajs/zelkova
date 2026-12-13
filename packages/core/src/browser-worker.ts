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
