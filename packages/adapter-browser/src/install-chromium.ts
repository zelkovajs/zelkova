import { createRequire } from 'node:module';

/** The version of playwright-core. Its Chromium build is the build that this package launches. */
const PLAYWRIGHT_VERSION = (createRequire(import.meta.url)('playwright-core/package.json') as { version: string }).version;

/**
 * The commands that install the Chromium build of this playwright-core. In a pnpm
 * project, `npx` finds playwright-core but no command of it, so pnpm needs `pnpm dlx`.
 */
export const INSTALL_CHROMIUM = `Run "npx playwright-core@${PLAYWRIGHT_VERSION} install chromium". In a pnpm project, run "pnpm dlx playwright-core@${PLAYWRIGHT_VERSION} install chromium".`;
