import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PASSWORD, buildConsole, enrollTotp, freePort, projectDir, startInstance } from './support/instance.js';
import type { Instance } from './support/instance.js';

// The test runs the Vite dev server with `console/vite.config.ts`. The proxy of that
// file sends `/v1` and `/auth` to the instance. The instance accepts the writes from
// the origin of the dev server, because `server.allowedOrigins` holds that origin.

const BROWSER_TIMEOUT_MS = 120_000;

let consoleDir: string | undefined;
let instance: Instance | undefined;
let vite: ViteDevServer | undefined;
let browser: Browser | undefined;
let devUrl = '';
const savedTarget = process.env['ZELKOVA_INSTANCE_URL'];

beforeAll(async () => {
  // `console.root` must hold `index.html`, so the instance needs a built console too.
  consoleDir = await buildConsole();
  const devPort = await freePort();
  devUrl = `http://localhost:${devPort}`;
  instance = await startInstance(consoleDir, { ZELKOVA__SERVER__ALLOWED_ORIGINS: devUrl });
  process.env['ZELKOVA_INSTANCE_URL'] = instance.url;
  vite = await createServer({
    configFile: join(projectDir, 'console', 'vite.config.ts'),
    logLevel: 'error',
    server: { port: devPort, host: 'localhost' },
  });
  await vite.listen();
  browser = await chromium.launch();
}, BROWSER_TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await instance?.close();
  if (savedTarget === undefined) delete process.env['ZELKOVA_INSTANCE_URL'];
  else process.env['ZELKOVA_INSTANCE_URL'] = savedTarget;
  if (consoleDir !== undefined) await rm(consoleDir, { recursive: true, force: true });
}, BROWSER_TIMEOUT_MS);

describe('the example console on the Vite dev server', () => {
  it('signs in and starts a run through the proxy', async () => {
    const context = await browser!.newContext({ baseURL: devUrl });
    const page = await context.newPage();

    await page.goto(`/invite/${instance!.inviteToken}`);
    await page.getByLabel('New password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Accept and sign in' }).click();
    await enrollTotp(page);
    await page.getByRole('heading', { name: 'Workflows', level: 1 }).waitFor();

    const form = page.getByRole('form', { name: 'greeting' });
    await form.getByLabel('Input of greeting').fill(JSON.stringify({ name: 'Lin' }));
    await form.getByRole('button', { name: 'Start greeting' }).click();
    await page.waitForURL(/\/runs\/run_/);
    await page.locator('[data-run-status="succeeded"]').waitFor({ timeout: 10_000 });
    const result = await page.getByLabel('Result').textContent();
    expect(JSON.parse(result ?? '')).toEqual({ message: 'Hello, Lin.' });

    // The page stayed on the dev server. Only the proxy reached the instance.
    expect(new URL(page.url()).origin).toBe(devUrl);
  }, BROWSER_TIMEOUT_MS);
});
