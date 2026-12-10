import { existsSync } from 'node:fs';

import { chromium } from 'playwright-core';

export { freePort, startLocalWorker } from '../../src/local-worker.js';
export type { LocalWorker } from '../../src/local-worker.js';

/** True when the Chromium of playwright-core is on this computer. Run `npx playwright-core install chromium` to get it. */
export function hasChromium(): boolean {
  return existsSync(chromium.executablePath());
}
