import { existsSync } from 'node:fs';

import { chromium } from 'playwright-core';

export { freePort, startLocalWorker } from '../../src/local-worker.js';
export type { LocalWorker } from '../../src/local-worker.js';

/**
 * True when the Chromium of playwright-core is on this computer. To get it, run this
 * command at the root of the repository:
 * `pnpm --filter @zelkovajs/adapter-browser exec playwright-core install chromium`.
 */
export function hasChromium(): boolean {
  return existsSync(chromium.executablePath());
}
