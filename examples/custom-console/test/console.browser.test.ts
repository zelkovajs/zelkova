import { rm } from 'node:fs/promises';

import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PASSWORD, buildConsole, enrollTotp, startInstance, totpCode } from './support/instance.js';
import type { Instance } from './support/instance.js';

// The test builds the example console with Vite, and the application serves it through
// the setting `console.root`. Chromium then drives the console. The instance runs on
// the embedded PostgreSQL and needs no model. Run `pnpm exec playwright install
// chromium` once on a new machine.

const BROWSER_TIMEOUT_MS = 120_000;

// #region lifecycle
let consoleDir: string | undefined;
let instance: Instance | undefined;
let browser: Browser | undefined;
/** The TOTP key of the owner. The first test adds it at `/enroll`. */
let totpKey = '';

beforeAll(async () => {
  consoleDir = await buildConsole();
  instance = await startInstance(consoleDir);
  browser = await chromium.launch();
}, BROWSER_TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  await instance?.close();
  if (consoleDir !== undefined) await rm(consoleDir, { recursive: true, force: true });
}, BROWSER_TIMEOUT_MS);
// #endregion lifecycle

/** A new page without cookies. It collects each page error and each refused resource of the policy. */
async function newPage(): Promise<{ page: Page; problems: string[] }> {
  const context = await browser!.newContext({ baseURL: instance!.url });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    // Chromium logs each 4xx response, for example the expected 401 before sign-in.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) problems.push(message.text());
  });
  return { page, problems };
}

describe('the example console in the browser', () => {
  it('accepts the invitation, signs in, starts a run and shows the result', async () => {
    const { page, problems } = await newPage();
    const url = instance!.url;

    // The server sends the security headers with each file of a custom console.
    const response = await page.goto(`/invite/${instance!.inviteToken}`);
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");
    await page.getByText(`Ada (${instance!.email})`).waitFor();
    await page.getByLabel('New password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Accept and sign in' }).click();
    totpKey = await enrollTotp(page);
    await page.getByRole('heading', { name: 'Workflows', level: 1 }).waitFor();

    // Sign out. A page of the console then opens /sign-in, with the page as `return`.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((current) => current.pathname === '/sign-in');
    await page.goto('/');
    await page.waitForURL((current) => current.pathname === '/sign-in');
    expect(new URL(page.url()).searchParams.get('return')).toBe('/');

    await page.getByLabel('Email').fill(instance!.email);
    await page.getByLabel('Password').fill('not the password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText('The email or the password is not correct.').waitFor();
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Code').fill(totpCode(totpKey));
    await page.getByRole('button', { name: 'Continue' }).click();

    // Home lists the workflows that the person can start.
    await page.getByRole('heading', { name: 'Workflows', level: 1 }).waitFor();
    const form = page.getByRole('form', { name: 'greeting' });
    await form.getByText('Write a greeting for a person').waitFor();

    await form.getByLabel('Input of greeting').fill(JSON.stringify({ name: 'Grace' }));
    await form.getByRole('button', { name: 'Start greeting' }).click();
    await page.waitForURL(/\/runs\/run_/);
    await page.locator('[data-run-status="succeeded"]').waitFor({ timeout: 10_000 });
    const result = await page.getByLabel('Result').textContent();
    expect(JSON.parse(result ?? '')).toEqual({ message: 'Hello, Grace.' });

    expect(new URL(page.url()).origin).toBe(url);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('ignores a return path that points outside the console', async () => {
    const { page } = await newPage();
    await page.goto(`/sign-in?return=${encodeURIComponent('//evil.example/x')}`);
    await page.getByLabel('Email').fill(instance!.email);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Code').fill(totpCode(totpKey));
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('heading', { name: 'Workflows', level: 1 }).waitFor();
    expect(new URL(page.url()).origin).toBe(instance!.url);
    expect(new URL(page.url()).pathname).toBe('/');
  }, BROWSER_TIMEOUT_MS);
});
