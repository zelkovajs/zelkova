import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { readSessionTicket, sealSessionFile } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright';
import { ulid } from 'ulid';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CONSOLE_LINKS,
  CONSOLE_TITLE,
  CRM_PASSWORD,
  OAUTH_CLIENTS,
  OAUTH_REDIRECT_URI,
  PASSWORD,
  buildConsole,
  removeBuild,
  startInstance,
} from './support/instance.js';
import type { TestWait } from './support/instance.js';
import type { AdapterRegistrationId, Caller, WaitId } from '../../src/contracts/index.js';
import { requestAccessToken } from '../../src/testing/oauth.js';
import type { WaitRow } from '../../src/runtime/waits.js';
import type { Instance, Person } from './support/instance.js';
import { totpCode } from '../identity/support/factors.js';
import { FAKE_CLIENT_SECRET } from '../identity/support/oidc.js';

// These tests drive the built console in Chromium with Playwright, against an
// instance on the embedded PostgreSQL. Run `pnpm exec playwright install chromium` once on a new machine.

const BROWSER_TIMEOUT_MS = 120_000;

// expect.poll stops after 1 second by default. A loaded machine can take longer to load or
// update the page, so a poll that waits for the page uses this timeout.
const PAGE_WAIT = { timeout: 30_000 };

let consoleRoot: string;
let instance: Instance;
let browser: Browser;
const contexts: BrowserContext[] = [];

beforeAll(async () => {
  consoleRoot = await buildConsole();
  instance = await startInstance(consoleRoot);
  browser = await chromium.launch();
}, BROWSER_TIMEOUT_MS);

afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  await browser?.close();
  await instance?.close();
  if (consoleRoot !== undefined) await removeBuild(consoleRoot);
}, BROWSER_TIMEOUT_MS);

interface Tab {
  page: Page;
  /** Each console error except a failed response, and each failed page script, as text. */
  problems: string[];
  /** Each dialog that a script opened, for example with `alert`. */
  dialogs: string[];
}

/** A new browser context without cookies, and one page in it. The default base URL is that of the main instance. */
async function newTab(baseURL: string = instance.url): Promise<Tab> {
  const context = await browser.newContext({ baseURL });
  contexts.push(context);
  const page = await context.newPage();
  const tab: Tab = { page, problems: [], dialogs: [] };
  page.on('console', (message) => {
    // Chromium logs each 4xx response, for example the expected 401 before sign-in. A
    // refused script, a policy violation or a React error is a problem.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) tab.problems.push(message.text());
  });
  page.on('pageerror', (error) => tab.problems.push(error.message));
  page.on('dialog', (dialog) => {
    tab.dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  return tab;
}

async function signIn(page: Page, person: Person): Promise<void> {
  await page.getByLabel('Email').fill(person.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** The heading of the Apps page at `/`. The instance sets `console.links`, so `/` shows it. */
function landingHeading(page: Page) {
  return page.getByRole('heading', { name: 'Apps', level: 1 });
}

/** Signs in from `/sign-in` and waits for the landing page. */
async function signedIn(person: Person): Promise<Tab> {
  const tab = await newTab();
  await tab.page.goto('/sign-in');
  await signIn(tab.page, person);
  await landingHeading(tab.page).waitFor();
  return tab;
}

/** Opens the row menu "Actions for <name>" and selects the item with the visible text `item`. */
async function rowAction(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

/** Starts a run from the form of `monthly-sales-report`, and returns the run ID from the page URL. */
async function startFromForm(page: Page): Promise<string> {
  await page.goto('/workflows/monthly-sales-report');
  await page.getByLabel(/month/i).fill('2026-10');
  await page.getByRole('button', { name: 'Start' }).click();
  await page.waitForURL(/\/runs\/run_/);
  const id = new URL(page.url()).pathname.split('/').pop();
  if (id === undefined) throw new Error('The page URL has no run ID.');
  return decodeURIComponent(id);
}

/** The answer schema of an approval: the same form as the approval of the runtime. */
const APPROVAL: TestWait = {
  question: 'Approve the <b>sales report</b> for 2026-10?\nThe total is 42.',
  answerSchema: {
    type: 'object',
    properties: { approve: { type: 'boolean' }, note: { type: 'string' } },
    required: ['approve'],
    additionalProperties: false,
  },
};

/** The text of the approval question on the page. The console removes the raw `<b>` tag and keeps the line break. */
const APPROVAL_TEXT = 'Approve the sales report for 2026-10?\nThe total is 42.';

/** A question in Markdown, with raw HTML, a script and a `javascript:` link that the console removes. */
const MARKDOWN_APPROVAL: TestWait = {
  ...APPROVAL,
  question:
    '# Sales of 2026-10\n\nThe total is **42**.\n\n| Customer | Total |\n| --- | --- |\n| Acme | 42 |\n\n' +
    '<script>alert("script")</script>\n\n<img src=x onerror="alert(1)">\n\n[Open](javascript:alert(2)) [Docs](https://zelkovajs.com/)',
};

/** Alice starts `monthly-sales-report` through the API. The run starts and opens the approval wait. */
async function aliceWaitingRun(wait: TestWait = APPROVAL): Promise<{ id: string; waitId: WaitId }> {
  const cookie = await instance.sessionCookie(instance.alice);
  const response = await fetch(`${instance.url}/v1/workflows/monthly-sales-report/runs`, {
    method: 'POST',
    headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
    body: JSON.stringify({ input: { month: '2026-10' } }),
  });
  expect(response.status).toBe(202);
  const { id } = (await response.json()) as { id: string };
  await instance.start(id);
  const waitId = await instance.openWait(id, wait);
  return { id, waitId };
}

async function waitRow(waitId: string): Promise<Pick<WaitRow, 'status' | 'answered_by'> | undefined> {
  const { rows } = await instance.pg.query<Pick<WaitRow, 'status' | 'answered_by'>>(
    'select status, answered_by from run_waits where id = $1',
    [waitId],
  );
  return rows[0];
}

/** The authorization request of an MCP client, as the client opens it in the browser of the person. */
function authorizeUrl(clientId: string): string {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: OAUTH_REDIRECT_URI,
    scope: 'zelkova offline_access',
    state: 'state-1',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  // Two resources: the router of the console must not join a repeated value into one value.
  query.append('resource', `${instance.url}/mcp`);
  query.append('resource', `${instance.url}/v1`);
  return `/auth/oauth2/authorize?${query.toString()}`;
}

/**
 * Answers the redirect URI of the client in the browser. `opened` resolves with the URL
 * that the browser opened. The object keeps `await` from waiting for that URL.
 */
async function clientCallback(page: Page): Promise<{ opened: Promise<URL> }> {
  let resolveOpened: (url: URL) => void = () => {};
  const opened = new Promise<URL>((resolve) => (resolveOpened = resolve));
  await page.route(`${new URL(OAUTH_REDIRECT_URI).origin}/**`, async (route) => {
    resolveOpened(new URL(route.request().url()));
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Client</title><h1>Client callback</h1>' });
  });
  return { opened };
}

async function grantScopes(accountId: string, clientId: string): Promise<(string[] | null)[]> {
  const { rows } = await instance.pg.query<{ scope: string[] | null }>(
    'select scope from client_grants where account_id = $1 and oauth_client_id = $2 and revoked_at is null',
    [accountId, clientId],
  );
  return rows.map((row) => row.scope);
}

/** Registers a chat service adapter on the Connections page, closes the dialog, and returns the credential. */
async function registerAdapter(page: Page, name: string): Promise<string> {
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Provider').fill('slack');
  await page.getByLabel('Tenant').fill(name);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `The credential of ${name}` });
  await dialog.waitFor();
  const credential = await dialog.getByLabel('Credential').inputValue();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.locator('tr', { hasText: name }).locator('[data-adapter-status="active"]').waitFor();
  return credential;
}

/** Links the platform user to Bob on the provider `slack` and the tenant. */
async function linkBob(tenant: string, user: string): Promise<void> {
  await instance.pg.query(
    `insert into linked_identities (id, account_id, provider, tenant, external_id, verified_via, verified_at)
     values ($1, $2, 'slack', $3, $4, 'channel-code', now())`,
    [`lnk_${randomBytes(8).toString('hex')}`, instance.bob.id, tenant, user],
  );
}

/** A request of the adapter: `GET /v1/me` with its credential and the platform user. */
function adapterMe(credential: string, user: string): Promise<Response> {
  return fetch(`${instance.url}/v1/me`, { headers: { authorization: `Bearer ${credential}`, 'zelkova-platform-user': user } });
}

/** Registers a chat service adapter through the API as Alice, and returns its ID. */
async function adapterId(name: string): Promise<AdapterRegistrationId> {
  const cookie = await instance.sessionCookie(instance.alice);
  const response = await fetch(`${instance.url}/v1/admin/adapters`, {
    method: 'POST',
    headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
    body: JSON.stringify({ name, provider: 'slack', tenant: name }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { registration: { id: AdapterRegistrationId } }).registration.id;
}

/** What the chat session manager does for an unlinked platform user: returns the path of the link page. */
async function linkPath(adapter: AdapterRegistrationId, user: string, displayName?: string): Promise<string> {
  const { url } = await instance.identity.links.startFromChannel(adapter, user, displayName);
  return new URL(url).pathname;
}

/** A request of Alice to the API with her session. Returns the response. */
async function aliceRequest(method: string, path: string, body?: unknown): Promise<Response> {
  const cookie = await instance.sessionCookie(instance.alice);
  return fetch(`${instance.url}${path}`, {
    method,
    headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Creates a service account through the API as Alice, and returns its ID. */
async function serviceAccount(serviceName: string, displayName: string, appRoles: string[]): Promise<string> {
  const response = await aliceRequest('POST', '/v1/admin/service-accounts', { serviceName, displayName, appRoles });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** Creates a schedule of `monthly-sales-report` through the API as Alice, and returns its ID. */
async function scheduleId(name: string, runAs: string): Promise<string> {
  const response = await aliceRequest('POST', '/v1/admin/schedules', {
    name,
    workflow: 'monthly-sales-report',
    input: { month: '2026-10' },
    when: { cron: '0 * * * *' },
    runAs,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

function navLinks(page: Page) {
  return page.getByRole('navigation', { name: 'Main' }).getByRole('link');
}

/** True when the page is not wider than the window. The test code has no DOM types, so the check is a string. */
async function fitsWindow(page: Page): Promise<boolean> {
  return (await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')) as boolean;
}

/**
 * Each problem of the header layout as text: a page wider than the window, a missing
 * item, or a visible item of the header that is outside the header or over a different
 * item. `expected` holds the name of each visible item, in order.
 */
async function headerProblems(page: Page, expected: string[]): Promise<string[]> {
  const problems: string[] = [];
  if (!(await fitsWindow(page))) problems.push('the page is wider than the window');
  const header = page.getByRole('banner');
  const box = await header.boundingBox();
  if (box === null) return [...problems, 'no header'];
  const items: { name: string; rect: { x: number; y: number; width: number; height: number } }[] = [];
  // Playwright counts an element with an empty box as not visible, so an item squeezed to nothing is missing.
  for (const element of await header.locator('a, button, [role="group"]').all()) {
    if (!(await element.isVisible())) continue;
    const rect = await element.boundingBox();
    if (rect === null) continue;
    items.push({ name: (await element.getAttribute('aria-label')) ?? (await element.textContent()) ?? '', rect });
  }
  const names = items.map((item) => item.name);
  if (JSON.stringify(names) !== JSON.stringify(expected)) problems.push(`the header shows ${JSON.stringify(names)}`);
  for (const item of items) {
    if (item.rect.x < box.x || item.rect.x + item.rect.width > box.x + box.width) problems.push(`${item.name} is outside the header`);
  }
  for (const [index, a] of items.entries()) {
    for (const b of items.slice(index + 1)) {
      const overlap =
        a.rect.x < b.rect.x + b.rect.width && b.rect.x < a.rect.x + a.rect.width && a.rect.y < b.rect.y + b.rect.height && b.rect.y < a.rect.y + a.rect.height;
      if (overlap) problems.push(`${a.name} is over ${b.name}`);
    }
  }
  return problems;
}

describe('console in the browser', () => {
  it('invitation: Erin chooses a password on /invite/<token> and sees the landing page', async () => {
    const response = await aliceRequest('POST', '/v1/admin/accounts', { email: 'erin@example.com', displayName: 'Erin' });
    expect(response.status).toBe(201);
    const { inviteUrl } = (await response.json()) as { inviteUrl: string };
    const { page, problems } = await newTab();
    await page.goto(new URL(inviteUrl).pathname);
    await expect.poll(() => page.getByText('erin@example.com').count(), PAGE_WAIT).toBe(1);
    await page.getByLabel('New password').fill(PASSWORD);
    await page.getByLabel('Type the password again').fill(PASSWORD);
    await page.getByRole('button', { name: 'Accept and sign in' }).click();
    await landingHeading(page).waitFor();
    expect(new URL(page.url()).pathname).toBe('/');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a member signs in and sees Home, Workflows and Runs, and no administration pages', async () => {
    const { page, problems } = await newTab();
    await page.goto('/');
    // Without a session, GET /v1/me answers 401, and the console goes to sign-in.
    await page.waitForURL((url) => url.pathname === '/sign-in');
    expect(new URL(page.url()).searchParams.get('return')).toBe('/');
    // The web server writes `console.title` into the page title, also before sign-in.
    expect(await page.title()).toBe(CONSOLE_TITLE);
    await signIn(page, instance.bob);
    // The sign-in opens `/` again: the landing page, because the instance sets `console.links`.
    await landingHeading(page).waitFor();
    expect(new URL(page.url()).pathname).toBe('/');
    await page.getByRole('main').getByRole('link', { name: CONSOLE_TITLE, exact: true }).click();
    await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/home');
    expect(await page.getByRole('banner').getByText(CONSOLE_TITLE, { exact: true }).count()).toBe(1);

    // The group Start holds each link of `console.links` after Home and Inbox. The groups with no page for Bob hide.
    expect(await navLinks(page).allTextContents()).toEqual(['Home', 'Inbox', 'Services', 'Handbook(a different site)', 'Workflows', 'Runs', 'Connections']);
    expect(await page.getByRole('navigation', { name: 'Main' }).getByRole('group').count()).toBe(2);
    for (const link of CONSOLE_LINKS) {
      expect(await navLinks(page).getByText(link.label).getAttribute('href')).toBe(link.href);
    }
    expect(await navLinks(page).getByText('Home').getAttribute('href')).toBe('/home');
    // My account is in the header beside Sign out, for each person.
    expect(await page.getByRole('banner').getByRole('link', { name: 'My account' }).getAttribute('href')).toBe('/account');
    const hrefs = await Promise.all((await page.locator('a').all()).map(async (link) => (await link.getAttribute('href')) ?? ''));
    expect(hrefs.filter((href) => href.startsWith('/admin') || href.startsWith('/owner'))).toEqual([]);

    // Home lists the workflows that Bob may run.
    await page.getByRole('link', { name: 'monthly-sales-report' }).waitFor();
    expect(await page.getByRole('link', { name: 'payroll' }).count()).toBe(0);

    await navLinks(page).getByText('Workflows').click();
    await page.getByRole('heading', { name: 'Workflows', level: 1 }).waitFor();
    await page.getByRole('link', { name: 'weekly-digest' }).waitFor();
    expect(await page.getByText('Version 1').count()).toBeGreaterThan(0);

    await navLinks(page).getByText('Runs').click();
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('landing page: / lists the console and then each link of console.links, and a link opens with a full page load', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const main = page.getByRole('main');
    const entries = main.getByRole('listitem').getByRole('link');
    // The text of the `https` entry ends with the hidden text of its mark.
    expect(await entries.allTextContents()).toEqual([CONSOLE_TITLE, 'Services', 'Handbook(a different site)']);
    expect(await entries.first().getAttribute('href')).toBe('/home');
    for (const link of CONSOLE_LINKS) {
      expect(await main.getByRole('link', { name: link.label }).getAttribute('href')).toBe(link.href);
    }
    // Only the entry with an `https` URL has the mark of a different site.
    expect(await main.getByRole('link', { name: 'Handbook (a different site)', exact: true }).count()).toBe(1);
    expect(await main.getByRole('link', { name: 'Services', exact: true }).count()).toBe(1);

    // The product name in the header opens `/` from each console page.
    await navLinks(page).getByText('Runs').click();
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    const name = page.getByRole('banner').getByRole('link', { name: CONSOLE_TITLE, exact: true });
    expect(await name.getAttribute('href')).toBe('/');
    await name.click();
    await landingHeading(page).waitFor();
    // The sidebar has no item for `/`, so no item is current.
    const nav = page.getByRole('navigation', { name: 'Main' });
    expect(await nav.locator('[aria-current="page"]').count()).toBe(0);

    // The application serves its own page at /services/. A route of the browser stands in for it.
    await page.route('**/services/', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Services</title><h1>Services of the application</h1>' }),
    );
    // A full page load clears this mark. A move of the console router keeps it.
    await page.evaluate(() => Object.assign(globalThis, { consoleMark: true }));
    await main.getByRole('link', { name: 'Services', exact: true }).click();
    await page.getByRole('heading', { name: 'Services of the application', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/services/');
    expect(await page.evaluate(() => (globalThis as { consoleMark?: boolean }).consoleMark)).toBeUndefined();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('landing page: without console.links, / redirects to /home, and the header has no extra link', async () => {
    const { page, problems } = await newTab();
    // A route of the browser removes the links from `GET /v1/me`, as for an instance without the setting.
    await page.route('**/v1/me', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { console: { links: unknown[] } };
      await route.fulfill({ response, json: { ...body, console: { ...body.console, links: [] } } });
    });
    await page.goto('/sign-in');
    await signIn(page, instance.bob);
    await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/home');
    expect(await navLinks(page).allTextContents()).toEqual(['Home', 'Inbox', 'Workflows', 'Runs', 'Connections']);

    await page.goto('/');
    await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/home');
    expect(await landingHeading(page).count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('signed-in account: the header shows the display name and the email next to Sign out', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const account = page.getByRole('banner').getByRole('group', { name: 'Signed-in account' });
    await expect.poll(() => account.getByText(instance.bob.displayName, { exact: true }).isVisible()).toBe(true);
    expect(await account.getByText(instance.bob.email, { exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole('banner').getByRole('button', { name: 'Sign out' }).isVisible()).toBe(true);

    // On a narrow screen the email hides, and the display name stays.
    await page.setViewportSize({ width: 375, height: 700 });
    await expect.poll(() => account.getByText(instance.bob.email, { exact: true }).isVisible()).toBe(false);
    expect(await account.getByText(instance.bob.displayName, { exact: true }).isVisible()).toBe(true);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('sidebar: an owner sees each item at 1920 px and at 375 px, with no overlap and no overflow, and the current page is marked', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.goto('/runs');
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    const groups = {
      Start: ['Home', 'Inbox', 'Services', 'Handbook(a different site)'],
      Automation: ['Workflows', 'Runs', 'Schedules'],
      Access: ['People', 'Roles', 'Administrators'],
      System: ['Secrets', 'Models', 'Data contexts', 'Logs', 'System'],
    };
    const all = [...groups.Start, ...groups.Automation, 'Connections', ...groups.Access, ...groups.System];
    const banner = page.getByRole('banner');
    const menuButton = banner.getByRole('button', { name: 'Open the menu' });

    // On a wide screen the sidebar shows each group, and the header has no menu button.
    const nav = page.getByRole('navigation', { name: 'Main' });
    expect(await navLinks(page).allTextContents()).toEqual(all);
    for (const [name, pages] of Object.entries(groups)) {
      expect(await nav.getByRole('group', { name, exact: true }).getByRole('link').allTextContents()).toEqual(pages);
    }
    expect(await nav.locator('[aria-current="page"]').allTextContents()).toEqual(['Runs']);
    expect(await menuButton.isVisible()).toBe(false);
    const headerItems = [CONSOLE_TITLE, 'Signed-in account', 'My account', 'Sign out'];
    expect(await headerProblems(page, headerItems)).toEqual([]);

    // On a narrow screen the sidebar hides, and the menu button opens it with the keyboard.
    await page.setViewportSize({ width: 375, height: 700 });
    await expect.poll(() => nav.count()).toBe(0);
    expect(await headerProblems(page, ['Open the menu', ...headerItems])).toEqual([]);
    await menuButton.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('dialog', { name: 'Menu' });
    await menu.waitFor();
    const menuNav = menu.getByRole('navigation', { name: 'Main' });
    expect(await menuNav.getByRole('link').allTextContents()).toEqual(all);
    expect(await menuNav.locator('[aria-current="page"]').allTextContents()).toEqual(['Runs']);
    expect(await fitsWindow(page)).toBe(true);
    await page.keyboard.press('Escape');
    await expect.poll(() => menu.count()).toBe(0);
    // The focus goes back to the button that opened the menu.
    expect(await page.evaluate("document.activeElement.getAttribute('aria-label')")).toBe('Open the menu');

    // A link in the menu opens its page and closes the menu.
    await menuButton.click();
    await menuNav.getByRole('link', { name: 'Logs' }).click();
    await page.getByRole('heading', { name: 'Logs', level: 1 }).waitFor();
    await expect.poll(() => menu.count()).toBe(0);
    await menuButton.click();
    expect(await menuNav.locator('[aria-current="page"]').allTextContents()).toEqual(['Logs']);

    // A wider window shows the sidebar, and the menu closes, so that the page is not inert.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(() => menu.count()).toBe(0);
    expect(await nav.locator('[aria-current="page"]').allTextContents()).toEqual(['Logs']);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('sidebar: a long label of console.links stays inside the sidebar', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const labels = ['Customer support knowledge base of the company', 'x'.repeat(60)];
    await page.route('**/v1/me', async (route) => {
      const response = await route.fetch();
      const me = (await response.json()) as { console: object };
      const links = labels.map((label) => ({ label, href: 'https://handbook.example.com/' }));
      await route.fulfill({ response, json: { ...me, console: { ...me.console, links } } });
    });
    await page.goto('/home');
    for (const label of labels) {
      const link = navLinks(page).filter({ hasText: label });
      await link.waitFor();
      expect(await link.evaluate((element: { scrollWidth: number; clientWidth: number }) => element.scrollWidth <= element.clientWidth)).toBe(true);
      const box = await link.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(224);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a run whose result is <script>alert(1)</script> shows the text, and no script runs', async () => {
    const { page, problems, dialogs } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    await instance.start(id);
    const script = '<script>alert(1)</script>';
    await instance.succeed(id, script);

    const result = page.locator('pre[aria-label="Result"]');
    await expect.poll(() => result.textContent(), { timeout: 5_000 }).toBe(script);
    expect(await page.locator('main script').count()).toBe(0);
    // The tests compile without the DOM types, so each script for the page is a string.
    expect(await page.evaluate("document.querySelectorAll('script:not([src])').length")).toBe(0);
    expect(dialogs).toEqual([]);

    // A JSON result with HTML in a value shows as formatted JSON text.
    const second = await startFromForm(page);
    await instance.start(second);
    await instance.succeed(second, { summary: '<img src=x onerror="alert(2)">', link: 'https://example.com' });
    await expect.poll(() => page.locator('pre[aria-label="Result"]').textContent(), { timeout: 5_000 }).toContain('"summary": "<img src=x');
    expect(await page.locator('main img').count()).toBe(0);
    expect(await page.locator('main a[href="https://example.com"]').count()).toBe(0);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('the starter watches a running run, and the change appears within a second without a reload', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    await instance.start(id);
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    const status = page.locator('[data-run-status]');
    await expect.poll(() => status.getAttribute('data-run-status'), PAGE_WAIT).toBe('running');
    // Issue 78: the text colour and the background change at the same moment.
    expect(await page.evaluate("getComputedStyle(document.querySelector('[data-run-status]')).transitionProperty")).toBe(
      'box-shadow',
    );
    // A reload would remove this mark.
    await page.evaluate("window.mark = 'same page'");
    // The long poll is open now. The change comes from the server, not from a poll timer.
    await page.waitForTimeout(500);

    const changed = Date.now();
    await instance.succeed(id, { draft: 'done' });
    await status.and(page.locator('[data-run-status="succeeded"]')).waitFor({ timeout: 1_000 });
    expect(Date.now() - changed).toBeLessThan(1_000);
    expect(await page.evaluate('window.mark')).toBe('same page');
    expect(await page.locator('pre[aria-label="Result"]').textContent()).toContain('"draft": "done"');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a queued run starts, and the run page shows running within a few seconds', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    const status = page.locator('[data-run-status]');
    await expect.poll(() => status.getAttribute('data-run-status'), PAGE_WAIT).toBe('queued');
    // The poll is open now. Before issue 57, the start showed only after the 30-second wait.
    await page.waitForTimeout(500);

    const started = Date.now();
    await instance.start(id);
    await status.and(page.locator('[data-run-status="running"]')).waitFor({ timeout: 3_000 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a double click on Start starts one run', async () => {
    const { page } = await signedIn(instance.bob);
    const before = instance.executor.enqueued.length;
    await page.goto('/workflows/monthly-sales-report');
    await page.getByLabel(/month/i).fill('2026-11');
    await page.getByRole('button', { name: 'Start' }).dblclick();
    await page.waitForURL(/\/runs\/run_/);
    await page.waitForTimeout(300);
    expect(instance.executor.enqueued.length).toBe(before + 1);
  }, BROWSER_TIMEOUT_MS);

  it('a retry after a network error sends the same Idempotency-Key, and one run starts', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const before = instance.executor.enqueued.length;
    const sent: { key: string | null; status: number }[] = [];
    // The first start reaches the server, and the server starts the run. Then the
    // browser gets a network error in place of the answer, and the console sends the
    // start again. The server answers 200 with the same run.
    await page.route('**/v1/workflows/monthly-sales-report/runs', async (route) => {
      const response = await route.fetch();
      sent.push({ key: await route.request().headerValue('idempotency-key'), status: response.status() });
      if (sent.length === 1) await route.abort('failed');
      else await route.fulfill({ response });
    });
    await page.goto('/workflows/monthly-sales-report');
    await page.getByLabel(/month/i).fill('2026-09');
    await page.getByRole('button', { name: 'Start' }).click();
    await page.waitForURL(/\/runs\/run_/);
    await page.getByRole('heading', { name: /^Run / }).waitFor();

    expect(sent.map((item) => item.status)).toEqual([202, 200]);
    expect(sent[0]?.key).toMatch(/^[0-9a-f]{32}$/);
    expect(sent[1]?.key).toBe(sent[0]?.key);
    expect(instance.executor.enqueued.length).toBe(before + 1);
    const id = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
    expect(instance.executor.enqueued.at(-1)?.runId).toBe(id);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a new submission after a success sends a new Idempotency-Key, and a second run starts', async () => {
    const { page } = await signedIn(instance.bob);
    const before = instance.executor.enqueued.length;
    const keys: (string | null)[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/v1/workflows/monthly-sales-report/runs')) {
        keys.push(request.headers()['idempotency-key'] ?? null);
      }
    });
    const first = await startFromForm(page);
    const second = await startFromForm(page);
    expect(second).not.toBe(first);
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
    expect(instance.executor.enqueued.length).toBe(before + 2);
  }, BROWSER_TIMEOUT_MS);

  it('the form checks the input in the browser before it sends it', async () => {
    const { page } = await signedIn(instance.bob);
    const before = instance.executor.enqueued.length;
    await page.goto('/workflows/monthly-sales-report');
    await page.getByLabel(/month/i).fill('October');
    await page.getByRole('button', { name: 'Start' }).click();
    await page.getByText(/does not match pattern/i).first().waitFor();
    expect(new URL(page.url()).pathname).toBe('/workflows/monthly-sales-report');
    expect(instance.executor.enqueued.length).toBe(before);
  }, BROWSER_TIMEOUT_MS);

  it('404: Bob opens a run of Alice by URL and sees "Not found or not yours", as for a run that does not exist', async () => {
    const cookie = await instance.sessionCookie(instance.alice);
    const response = await fetch(`${instance.url}/v1/workflows/weekly-digest/runs`, {
      method: 'POST',
      headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    });
    expect(response.status).toBe(202);
    const { id } = (await response.json()) as { id: string };

    const { page } = await signedIn(instance.bob);
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    await page.getByText('Not found or not yours.').waitFor();
    await page.goto('/runs/run_01JZZZZZZZZZZZZZZZZZZZZZZZ');
    await page.getByText('Not found or not yours.').waitFor();
  }, BROWSER_TIMEOUT_MS);

  it('401: after the session ends, the next request goes to sign-in, and sign-in returns to the same page', async () => {
    const { page } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    await page.getByRole('heading', { name: /^Run / }).waitFor();
    // The run page reads its logs after the run. Without this wait, that read gets the 401 first.
    const logs = page.getByRole('region', { name: 'Logs' });
    await logs.getByRole('table').or(logs.getByText('The run has no log entries yet.')).waitFor();
    await instance.pg.query('delete from auth_sessions');

    await navLinks(page).getByText('Runs').click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
    expect(new URL(page.url()).searchParams.get('return')).toBe('/runs');
    await signIn(page, instance.bob);
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/runs');
    await page.getByRole('link', { name: id }).waitFor();
  }, BROWSER_TIMEOUT_MS);

  it('a return parameter that points outside the console is ignored, and the person goes to /', async () => {
    for (const target of ['https://evil.example/', '//evil.example/x', '/v1/me', '/auth/oauth2/authorize?client_id=x', '/mcp']) {
      const { page } = await newTab();
      await page.goto(`/sign-in?return=${encodeURIComponent(target)}`);
      await signIn(page, instance.bob);
      await landingHeading(page).waitFor();
      expect(new URL(page.url()).origin).toBe(instance.url);
      expect(new URL(page.url()).pathname).toBe('/');
    }
  }, BROWSER_TIMEOUT_MS);

  it('403: a start without the permission names the missing permission', async () => {
    const { page } = await signedIn(instance.bob);
    await page.goto('/workflows/weekly-digest');
    await page.getByRole('button', { name: 'Start' }).waitFor();
    await instance.pg.query(`delete from role_assignments where account_id = $1 and role = 'reporter'`, [instance.bob.id]);
    try {
      await page.getByRole('button', { name: 'Start' }).click();
      await page.getByText('This needs a permission that you do not have: reports:run.').waitFor();
    } finally {
      await instance.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'reporter', $2)`, [
        instance.bob.id,
        instance.alice.id,
      ]);
    }
  }, BROWSER_TIMEOUT_MS);

  it('no page breaks the content security policy, and each page uses the shadcn/ui components', async () => {
    const tab = await newTab();
    const { page } = tab;
    // A violation fires the event `securitypolicyviolation`. Playwright adds this init
    // script through the DevTools protocol, so the policy of the page does not refuse it.
    await page.addInitScript(
      "window.violations = []; document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective + ' ' + event.blockedURI));",
    );
    const violations = async (): Promise<string[]> => (await page.evaluate('window.violations')) as string[];
    const policyErrors = (): string[] => tab.problems.filter((text) => /content security policy/i.test(text));
    const visited: string[] = [];
    const check = async (route: string): Promise<void> => {
      visited.push(route);
      // Each page shows at least one shadcn/ui component, and the stylesheet applies.
      await page.locator('[data-slot]:visible').first().waitFor();
      expect(await violations(), route).toEqual([]);
      expect(policyErrors(), route).toEqual([]);
    };

    await page.goto('/sign-in');
    await check('/sign-in');
    const background = await page.evaluate('getComputedStyle(document.body).backgroundColor');
    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    await page.goto('/invite/not-a-token');
    await page.getByText('This invitation does not exist').waitFor();
    await check('/invite/<token>');

    await page.goto('/sign-in');
    await signIn(page, instance.bob);
    await landingHeading(page).waitFor();
    await check('/');
    await page.goto('/home');
    await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    await check('/home');
    await page.goto('/workflows');
    await page.getByRole('link', { name: 'weekly-digest' }).waitFor();
    await check('/workflows');
    await page.goto('/workflows/monthly-sales-report');
    await page.getByLabel(/month/i).fill('October');
    await page.getByRole('button', { name: 'Start' }).click();
    await page.getByText(/does not match pattern/i).first().waitFor();
    await check('/workflows/<name>');
    const id = await startFromForm(page);
    await instance.start(id);
    await instance.succeed(id, { total: 1 });
    await page.locator('[data-run-status="succeeded"]').waitFor();
    await check('/runs/<id>');
    await page.goto('/runs');
    await page.getByRole('link', { name: id }).waitFor();
    await check('/runs');
    await page.goto('/inbox');
    await page.getByRole('heading', { name: 'Inbox', level: 1 }).waitFor();
    await check('/inbox');
    await page.goto('/account');
    await page.getByRole('region', { name: 'Profile' }).waitFor();
    await check('/account');
    await page.goto('/connections');
    await page.getByText('No client has access to your account.').or(page.locator('[data-grant-id]').first()).waitFor();
    await check('/connections');
    await page.goto('/no-such-page');
    await check('not found');

    expect(visited).toHaveLength(12);
    // react-jsonschema-form logs each refused submission. The form above causes one on purpose.
    expect(tab.problems.filter((text) => !text.startsWith('Form validation failed'))).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an array field and a multi-select enum use the shadcn/ui components, and break no content security policy', async () => {
    const tab = await newTab();
    const { page } = tab;
    await page.addInitScript(
      "window.violations = []; document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective + ' ' + event.blockedURI));",
    );
    const bodies: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/v1/workflows/team-digest/runs')) bodies.push(request.postDataJSON());
    });
    await page.goto('/sign-in');
    await signIn(page, instance.bob);
    await landingHeading(page).waitFor();
    await page.goto('/workflows/team-digest');

    // The array field is a fieldset with the title as its legend.
    const recipients = page.getByRole('group', { name: 'Recipients' });
    await recipients.waitFor();
    expect(await recipients.getAttribute('data-slot')).toBe('array-field');
    const add = recipients.getByRole('button', { name: 'Add' });
    expect(await add.getAttribute('data-slot')).toBe('button');
    // The schema asks for one item at least, so the form shows one row at first.
    await recipients.getByRole('textbox', { name: 'Recipients-1' }).fill('ana@example.com');
    await add.click();
    const second = recipients.getByRole('textbox', { name: 'Recipients-2' });
    expect(await second.getAttribute('data-slot')).toBe('input');
    await second.fill('bo@example.com');
    expect(await recipients.locator('[data-slot="array-item"]').count()).toBe(2);
    const moveUp = recipients.getByRole('button', { name: 'Move up' }).nth(1);
    expect(await moveUp.getAttribute('data-slot')).toBe('button');
    await moveUp.click();
    expect(await recipients.getByRole('textbox', { name: 'Recipients-1' }).inputValue()).toBe('bo@example.com');
    await recipients.getByRole('button', { name: 'Add' }).click();
    await recipients.getByRole('button', { name: 'Remove' }).nth(2).click();
    expect(await recipients.locator('[data-slot="array-item"]').count()).toBe(2);

    // The multi-select enum is a group of shadcn/ui checkboxes. The label of the field names the group.
    const sections = page.getByRole('group', { name: 'Sections' });
    expect(await sections.getByRole('checkbox').count()).toBe(3);
    const sales = sections.getByRole('checkbox', { name: 'sales' });
    expect(await sales.getAttribute('data-slot')).toBe('checkbox');
    // A person can use the keyboard: the space key toggles the checkbox in focus.
    await sales.focus();
    await page.keyboard.press('Space');
    expect(await sales.getAttribute('aria-checked')).toBe('true');
    // A click on the label of a checkbox toggles it too.
    await sections.getByText('hiring', { exact: true }).click();
    expect(await sections.getByRole('checkbox', { name: 'hiring' }).getAttribute('aria-checked')).toBe('true');
    expect(await sections.getByRole('checkbox', { name: 'support' }).getAttribute('aria-checked')).toBe('false');

    await page.getByRole('button', { name: 'Start' }).click();
    await page.waitForURL(/\/runs\/run_/);
    expect(bodies).toEqual([{ input: { recipients: ['bo@example.com', 'ana@example.com'], sections: ['sales', 'hiring'] } }]);
    expect(await page.evaluate('window.violations')).toEqual([]);
    expect(tab.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a wrong password shows a message and keeps the person on sign-in', async () => {
    const { page } = await newTab();
    await page.goto('/sign-in');
    await page.getByLabel('Email').fill(instance.bob.email);
    await page.getByLabel('Password').fill('not the password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText('The email or the password is not correct.').waitFor();
    expect(new URL(page.url()).pathname).toBe('/sign-in');
  }, BROWSER_TIMEOUT_MS);

  it('logs: an owner with zelkova:logs sees the Logs page and filters it, and a member does not see it', async () => {
    // The largest log IDs, so these entries come first. The other tests write more entries.
    const adminEntry = 'log_7ZZZZZZZZZZZZZZZZZZZZZZZZB';
    const requestEntry = 'log_7ZZZZZZZZZZZZZZZZZZZZZZZZA';
    const modelEntry = 'log_7ZZZZZZZZZZZZZZZZZZZZZZZZ9';
    await instance.pg.query(
      `insert into logs (id, at, kind, account_id, outcome, meta) values ($1, now(), 'admin', $2, 'ok', $3), ($4, now(), 'request', $2, 'ok', null)`,
      [adminEntry, instance.alice.id, JSON.stringify({ action: 'keys.rewrap' }), requestEntry],
    );
    // A model call that a fallback model answered (#752).
    await instance.pg.query(
      `insert into logs (id, at, kind, account_id, name, outcome, meta) values ($1, now(), 'model.call', $2, 'default', 'ok', $3)`,
      [modelEntry, instance.alice.id, JSON.stringify({ call: 'draft', servedBy: 'claude-opus-4-8', costEstimated: true })],
    );

    const { page, problems } = await signedIn(instance.alice);
    const items = await navLinks(page).allTextContents();
    expect(items.slice(-3)).toEqual(['Data contexts', 'Logs', 'System']);
    await navLinks(page).getByText('Logs').click();
    await page.getByRole('heading', { name: 'Logs', level: 1 }).waitFor();
    const adminRow = page.locator(`[data-log-id="${adminEntry}"]`);
    await adminRow.waitFor();
    await adminRow.getByText('Show').click();
    expect(await adminRow.getByLabel(`Details of ${adminEntry}`).textContent()).toContain('keys.rewrap');
    const modelRow = page.locator(`[data-log-id="${modelEntry}"]`);
    expect(await modelRow.locator('td:nth-child(6)').textContent()).toBe('defaultAnswered by the fallback model claude-opus-4-8');

    await page.getByLabel('Kind', { exact: true }).selectOption('request');
    await page.getByRole('button', { name: 'Apply' }).click();
    await page.locator(`[data-log-id="${requestEntry}"]`).waitFor();
    await expect.poll(() => adminRow.count()).toBe(0);
    expect(new Set(await page.locator('[data-log-id] td:nth-child(2)').allTextContents())).toEqual(new Set(['request']));
    expect(problems).toEqual([]);

    const member = await signedIn(instance.bob);
    expect(await navLinks(member.page).allTextContents()).not.toContain('Logs');
    await member.page.goto('/admin/logs');
    await member.page.getByText('This needs a permission that you do not have: zelkova:logs.').waitFor();
    expect(member.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an administrator chooses one workflow, and the Logs page shows only its entries', async () => {
    // No workflow of the instance has these names, so only these two entries have them.
    const reportEntry = 'log_7ZZZZZZZZZZZZZZZZZZZZZZZWB';
    const reminderEntry = 'log_7ZZZZZZZZZZZZZZZZZZZZZZZWA';
    await instance.pg.query(
      `insert into logs (id, at, kind, workflow, account_id, name, outcome) values ($1, now(), 'step', 'logs-report', $2, 'draft', 'ok'), ($3, now(), 'step', 'logs-reminder', $2, 'send', 'ok')`,
      [reportEntry, instance.alice.id, reminderEntry],
    );

    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/logs');
    await page.getByRole('heading', { name: 'Logs', level: 1 }).waitFor();
    await page.locator(`[data-log-id="${reminderEntry}"]`).waitFor();

    await page.getByLabel('Workflow').fill('logs-report');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect.poll(() => page.locator('[data-log-id]').count(), PAGE_WAIT).toBe(1);
    await page.locator(`[data-log-id="${reportEntry}"]`).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('run logs: the starter sees the logs of the run on the run page, and they refresh when the status changes', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    const logs = page.getByRole('region', { name: 'Logs' });
    await logs.waitFor();
    expect(await logs.getByRole('columnheader').allTextContents()).not.toContain('Run');

    // The page read the logs already. The entry shows after the next change of the status.
    const entry = 'log_7ZZZZZZZZZZZZZZZZZZZZZZZZC';
    await instance.pg.query(
      `insert into logs (id, at, kind, run_id, account_id, name, outcome, meta) values ($1, now(), 'step', $2, $3, 'gather', 'ok', $4)`,
      [entry, id, instance.bob.id, JSON.stringify({ rows: 3 })],
    );
    await instance.start(id);
    const row = logs.locator(`[data-log-id="${entry}"]`);
    await row.waitFor({ timeout: 5_000 });
    expect(await row.getByText('gather').count()).toBe(1);
    await row.getByText('Show').click();
    expect(await row.getByLabel(`Details of ${entry}`).textContent()).toContain('"rows": 3');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
  it('steps: the starter sees a step with three attempts and its result, and the steps refresh when the status changes', async () => {
    const { page, problems, dialogs } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    const steps = page.getByRole('region', { name: 'Steps' });
    await steps.getByText('The run has no steps yet.').waitFor();

    // Two attempts fail and the third one saves a result. A second step fails.
    const failed = { error: { code: 'source_unavailable', message: '' } };
    instance.executor.engineSteps.set(id, [
      { name: '$start', output: true, startedAtMs: 1_000, completedAtMs: 1_001 },
      { name: 'gather#1', output: failed, startedAtMs: 1_002, completedAtMs: 1_003 },
      { name: 'gather#2', output: failed, startedAtMs: 2_000, completedAtMs: 2_001 },
      {
        name: 'gather#3',
        output: { ok: await instance.stepResult(id, 'gather#3', { rows: 3, note: '<img src=x onerror="alert(1)">' }) },
        startedAtMs: 3_000,
        completedAtMs: 3_001,
      },
      { name: 'draft#1', output: { error: { code: 'non_retryable', message: '' } }, startedAtMs: 4_000, completedAtMs: 4_001 },
      { name: 'summary#1', output: { ok: await instance.stepResult(id, 'summary#1', 'All good.') }, startedAtMs: 5_000, completedAtMs: 5_001 },
    ]);
    // The page read the steps already. They show after the next change of the status.
    await instance.start(id);
    const gather = steps.locator('[data-step="gather"]');
    await gather.waitFor({ timeout: 5_000 });
    expect(await gather.locator('[data-step-attempts]').textContent()).toBe('3');
    expect(await gather.locator('[data-step-status]').getAttribute('data-step-status')).toBe('completed');
    expect(await gather.getByLabel('Result of the step gather').textContent()).toContain('"rows": 3');
    expect(await steps.locator('img').count()).toBe(0);
    // A string result shows as it is, and a failed step shows its error code.
    expect(await steps.getByLabel('Result of the step summary').textContent()).toBe('All good.');
    const draft = steps.locator('[data-step="draft"]');
    expect(await draft.locator('[data-step-status]').getAttribute('data-step-status')).toBe('failed');
    expect(await draft.getByText('non_retryable').count()).toBe(1);

    // An administrator with zelkova:runs-all sees the steps and the Cancel button of a run of a different person.
    const admin = await signedIn(instance.alice);
    await admin.page.goto(`/runs/${encodeURIComponent(id)}`);
    await admin.page.locator('[data-step="gather"] [data-step-attempts]').waitFor();
    expect(await admin.page.getByRole('button', { name: 'Cancel run' }).count()).toBe(1);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
    expect(admin.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('after the session expires, Cancel run goes to sign-in, and nothing is cancelled without a second click', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    await instance.start(id);
    await page.locator('[data-run-status="running"]').waitFor({ timeout: 5_000 });
    // The run page reads its steps and logs after the run. Without this wait, one of those reads gets the 401 first.
    await page.getByRole('region', { name: 'Steps' }).getByText('The run has no steps yet.').waitFor();
    const logs = page.getByRole('region', { name: 'Logs' });
    await logs.getByRole('table').or(logs.getByText('The run has no log entries yet.')).waitFor();
    const cancels: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith(`/v1/runs/${id}/cancel`)) cancels.push(request.method());
    });

    // Keep the run: the dialog closes, and the page sends nothing.
    await page.getByRole('button', { name: 'Cancel run' }).click();
    const confirm = page.getByRole('dialog', { name: `Cancel run ${id}?` });
    await confirm.waitFor();
    expect(await confirm.getByText('monthly-sales-report', { exact: false }).count()).toBe(1);
    await confirm.getByRole('button', { name: 'Keep the run' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect(cancels).toEqual([]);

    await instance.pg.query('delete from auth_sessions');
    await page.getByRole('button', { name: 'Cancel run' }).click();
    await confirm.getByRole('button', { name: `Cancel run ${id}` }).click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
    expect(new URL(page.url()).searchParams.get('return')).toBe(`/runs/${id}`);
    expect(cancels).toEqual(['POST']);

    await signIn(page, instance.bob);
    await page.waitForURL((url) => url.pathname === `/runs/${id}`);
    await page.locator('[data-run-status="running"]').waitFor();
    await page.getByRole('button', { name: 'Cancel run' }).waitFor();
    // The page does not open the confirmation again, and it sends no cancel by itself.
    await page.waitForTimeout(500);
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(cancels).toEqual(['POST']);
    const before = await instance.pg.query<{ status: string }>('select status from runs where id = $1', [id]);
    expect(before.rows[0]?.status).toBe('running');

    // The second click cancels the run, and the page shows the reason.
    await page.getByRole('button', { name: 'Cancel run' }).click();
    await confirm.getByRole('button', { name: `Cancel run ${id}` }).click();
    await page.locator('[data-run-status="cancelled"]').waitFor({ timeout: 5_000 });
    expect(await page.locator('[data-cancel-reason]').textContent()).toBe('The starter cancelled the run.');
    expect(await page.getByRole('button', { name: 'Cancel run' }).count()).toBe(0);
    const after = await instance.pg.query<{ status: string; cancel_reason: string }>(
      'select status, cancel_reason from runs where id = $1',
      [id],
    );
    expect(after.rows[0]).toEqual({ status: 'cancelled', cancel_reason: 'user' });
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('diagram: the starter sees the sections with their waits, an approver sees only names and status, and a run with no section shows none', async () => {
    const { id, waitId } = await aliceWaitingRun();
    const starter = await signedIn(instance.alice);
    const read = starter.page.waitForResponse((response) => response.url().endsWith(`/v1/runs/${id}/sections`));
    await starter.page.goto(`/runs/${encodeURIComponent(id)}`);
    await read;
    await starter.page.getByRole('region', { name: 'Steps' }).waitFor();
    const diagram = (page: Page) => page.getByRole('region', { name: 'Process' });
    expect(await diagram(starter.page).count()).toBe(0);

    const { rows } = await instance.pg.query<{ name: string }>('select name from run_waits where id = $1', [waitId]);
    const loop = [1, 2, 3, 4].flatMap((n) => [
      { name: `$section:${n}:start`, output: { name: n % 2 === 1 ? 'Draft <b>report</b>' : 'Approve' } },
      ...(n === 4 ? [{ name: `$wait:${rows[0]!.name}#open`, output: waitId }] : [{ name: `$section:${n}:end`, output: { ok: true } }]),
    ]);
    instance.executor.engineSteps.set(id, loop);
    await starter.page.reload();
    const approve = diagram(starter.page).locator('[data-section="Approve"]');
    await approve.waitFor();
    expect(await approve.getAttribute('data-section-status')).toBe('waiting');
    expect(await approve.locator('[data-section-wait]').allTextContents()).toEqual([`${rows[0]!.name}: open`]);
    const draft = diagram(starter.page).locator('[data-section="Draft <b>report</b>"]');
    expect(await draft.textContent()).toBe('Draft <b>report</b>Completed, 2 times');
    const edges = await diagram(starter.page).locator('[data-section-edge]').all();
    expect(await Promise.all(edges.map((edge) => edge.getAttribute('data-section-edge')))).toEqual(['0-1', '1-2', '2-1']);
    expect(await diagram(starter.page).locator('[data-section-edge-label]').allTextContents()).toEqual(['2×']);

    const approver = await signedIn(instance.bob);
    await approver.page.goto(`/runs/${encodeURIComponent(id)}`);
    const seen = diagram(approver.page).locator('[data-section="Approve"]');
    await seen.waitFor();
    expect(await seen.getAttribute('data-section-status')).toBe('waiting');
    expect(await diagram(approver.page).locator('[data-section-wait]').count()).toBe(0);

    // The cancel changes the diagram without a reload.
    await starter.page.getByRole('button', { name: 'Cancel run' }).click();
    await starter.page.getByRole('dialog').getByRole('button', { name: `Cancel run ${id}` }).click();
    await diagram(starter.page).locator('[data-section="Approve"][data-section-status="cancelled"]').waitFor({ timeout: 5_000 });
    expect(await diagram(starter.page).locator('[data-section-end]').textContent()).toBe('Cancelled');
    expect(starter.problems).toEqual([]);
    expect(approver.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('workflow page: the diagram shows the sections of the code with each path, needs no run, and does not show for a workflow with no section', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const diagram = page.getByRole('region', { name: 'Diagram' });
    await page.goto('/workflows/team-digest');
    await page.getByRole('button', { name: 'Start' }).waitFor();
    expect(await diagram.count()).toBe(0);

    const runs: string[] = [];
    page.on('request', (request) => void (request.url().includes('/v1/runs') && runs.push(request.url())));
    await page.goto('/workflows/monthly-sales-report');
    await diagram.waitFor();
    expect(await diagram.locator('[data-section]').allTextContents()).toEqual(['Load sales', 'Summarize <b>rows</b>', 'Draft report', 'Approve', 'Save report']);
    const edges = await diagram.locator('[data-section-edge]').all();
    expect((await Promise.all(edges.map((edge) => edge.getAttribute('data-section-edge')))).sort()).toEqual(['0-1', '1-2', '1-3', '2-3', '3-4', '4-3', '4-5', '4-6', '5-6']);
    expect(await diagram.locator('[data-section-edge-label="1-2"]').textContent()).toMatch(/^rows\.length > 100$/);
    expect(await diagram.locator('[data-section-edge-label="4-3"]').textContent()).toBe('!approved');
    expect(await diagram.locator('[data-section-end]').textContent()).toBe('End');
    expect(runs).toEqual([]);
    expect(problems).toEqual([]);
    await startFromForm(page);
  }, BROWSER_TIMEOUT_MS);

  it('cancel: a person who may only answer the wait sees no steps and no Cancel button', async () => {
    const { id } = await aliceWaitingRun();
    const { page, problems } = await signedIn(instance.bob);
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    await expect.poll(() => page.locator('[data-wait-question]').textContent(), PAGE_WAIT).toBe(APPROVAL_TEXT);
    await page.waitForResponse((response) => response.url().endsWith(`/v1/runs/${id}/steps`));
    await expect.poll(() => page.getByRole('region', { name: 'Steps' }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Cancel run' }).count()).toBe(0);

    // The starter sees both.
    const starter = await signedIn(instance.alice);
    await starter.page.goto(`/runs/${encodeURIComponent(id)}`);
    await starter.page.getByRole('region', { name: 'Steps' }).waitFor();
    await starter.page.getByRole('button', { name: 'Cancel run' }).waitFor();
    expect(problems).toEqual([]);
    expect(starter.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('run logs: a person who may only answer the wait sees no Logs section and no error message', async () => {
    const { id } = await aliceWaitingRun();
    const { page, problems } = await signedIn(instance.bob);
    const logsRead = page.waitForResponse((response) => response.url().includes(`/v1/runs/${id}/logs`));
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    await expect.poll(() => page.locator('[data-wait-question]').textContent(), PAGE_WAIT).toBe(APPROVAL_TEXT);
    expect((await logsRead).status()).toBe(404);
    await expect.poll(() => page.getByRole('region', { name: 'Logs' }).count()).toBe(0);
    expect(await page.getByText('Not found or not yours', { exact: false }).count()).toBe(0);

    // The starter sees the logs.
    const starter = await signedIn(instance.alice);
    await starter.page.goto(`/runs/${encodeURIComponent(id)}`);
    await starter.page.getByRole('region', { name: 'Logs' }).waitFor();
    expect(problems).toEqual([]);
    expect(starter.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('cancel reason: the page names a known reason and shows a reason of the starter as text', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const shown: Record<string, string> = {
      'account-suspended': 'An administrator suspended the account of the starter, so Zelkova cancelled the run.',
      upgrade: 'A new version of the application does not have this workflow version, so Zelkova cancelled the run.',
      '<b>Wrong month</b>': '<b>Wrong month</b>',
    };
    for (const [reason, text] of Object.entries(shown)) {
      const id = await startFromForm(page);
      const runId = instance.queued(id).runId;
      await instance.executor.host.records.transition({ id: runId, from: 'queued', to: 'cancelled', cancelReason: reason, retentionMs: 60_000 });
      await page.goto(`/runs/${encodeURIComponent(id)}`);
      await page.locator('[data-run-status="cancelled"]').waitFor({ timeout: 5_000 });
      expect(await page.locator('[data-cancel-reason]').textContent()).toBe(text);
      expect(await page.locator('main b').count()).toBe(0);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('restricted models: the run page shows the models of a run that read a restricted context', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const id = await startFromForm(page);
    await page.locator('[data-run-status="queued"]').waitFor();
    expect(await page.locator('[data-run-restriction]').count()).toBe(0);

    // The same columns that RunHooks.restrictModels sets at the first read of crm.
    const restrict = (models: string) =>
      instance.pg.query(
        `update runs set restricted_models = $2::text[],
           restricted_contexts = jsonb_build_array(jsonb_build_object('name', 'crm', 'models', to_jsonb($2::text[]))) where id = $1`,
        [id, models],
      );
    await restrict('{default}');
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    const restriction = page.locator('[data-run-restriction]');
    await restriction.waitFor();
    expect(await restriction.getAttribute('data-run-restriction')).toBe('default');
    expect(await page.getByText('Restricted to models').count()).toBe(1);
    expect(await restriction.textContent()).toBe('default');

    // An empty list: the run can use no model.
    await restrict('{}');
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    await expect.poll(() => restriction.textContent(), PAGE_WAIT).toBe('The run can use no model');
    expect(await restriction.getAttribute('data-run-restriction')).toBe('');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('people: an owner invites a person, sees the invitation URL once, and assigns and removes roles', async () => {
    const tab = await newTab();
    const { page } = tab;
    await page.addInitScript(
      "window.violations = []; document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective + ' ' + event.blockedURI));",
    );
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/sign-in');
    await signIn(page, instance.alice);
    await landingHeading(page).waitFor();
    await navLinks(page).getByText('People').click();
    await page.getByRole('heading', { name: 'People', level: 1 }).waitFor();
    await page.locator('tr', { hasText: 'bob@example.com' }).waitFor();

    // The invitation URL shows once in a dialog, with a warning and a copy button.
    await page.getByLabel('Email', { exact: true }).fill('carol@example.com');
    await page.getByLabel('Name', { exact: true }).fill('Carol');
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'The invitation URL of Carol' });
    await dialog.waitFor();
    expect(await dialog.getByText('The console shows this URL only once.').count()).toBe(1);
    const url = await dialog.getByLabel('Invitation URL').inputValue();
    expect(url).toMatch(new RegExp(`^${instance.url}/invite/[A-Za-z0-9_-]+$`));
    await dialog.getByRole('button', { name: 'Copy' }).click();
    await dialog.getByRole('button', { name: 'Copied' }).waitFor();
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe(url);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    const token = url.slice(url.lastIndexOf('/') + 1);
    expect(await page.content()).not.toContain(token);

    // The URL opens the invitation of Carol.
    const carolTab = await newTab();
    await carolTab.page.goto(`/invite/${token}`);
    await carolTab.page.getByText('carol@example.com').waitFor();

    const row = page.locator('tr', { hasText: 'carol@example.com' });
    await row.locator('[data-account-status="invited"]').waitFor();
    const { rows } = await instance.pg.query<{ id: string }>(`select id from accounts where email = 'carol@example.com'`);
    const carol = rows[0]?.id;
    expect(carol).toBeDefined();

    // An administrator assigns a role from the roles of GET /v1/admin/roles.
    await row.getByLabel('Role for Carol').selectOption('payroll');
    await row.getByRole('button', { name: 'Assign' }).click();
    await row.locator('[data-role="payroll"]').waitFor();
    const assigned = await instance.pg.query<{ role: string }>(`select role from role_assignments where account_id = $1`, [carol]);
    expect(assigned.rows.map((item) => item.role)).toEqual(['payroll']);

    // A role that the roles file does not define shows as unknown, and the administrator removes it.
    await instance.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'retired', $2)`, [
      carol,
      instance.alice.id,
    ]);
    await page.reload();
    const retired = row.locator('[data-role="retired"]');
    await retired.waitFor();
    expect(await retired.textContent()).toContain('(unknown)');
    await row.getByRole('button', { name: 'Remove the role retired from Carol' }).click();
    await expect.poll(() => retired.count()).toBe(0);
    expect(await row.locator('[data-role="payroll"]').count()).toBe(1);

    // A new invitation ends the old one and shows the new URL once.
    await rowAction(page, 'Carol (carol@example.com)', 'New invitation');
    const again = page.getByRole('dialog', { name: 'The invitation URL of Carol' });
    await again.waitFor();
    const second = await again.getByLabel('Invitation URL').inputValue();
    expect(second).not.toBe(url);
    await page.keyboard.press('Escape');
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect(await page.content()).not.toContain(second.slice(second.lastIndexOf('/') + 1));

    expect(await page.evaluate('window.violations')).toEqual([]);
    expect(tab.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('people: a suspension needs a confirmation that names the account, and the owner reactivates it', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/people');
    await page.getByLabel('Email', { exact: true }).fill('dave@example.com');
    await page.getByLabel('Name', { exact: true }).fill('Dave');
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    const row = page.locator('tr', { hasText: 'dave@example.com' });
    await row.locator('[data-account-status="invited"]').waitFor();

    // Cancel changes nothing.
    await rowAction(page, 'Dave (dave@example.com)', 'Suspend');
    const confirm = page.getByRole('dialog', { name: 'Suspend Dave?' });
    await confirm.waitFor();
    expect(await confirm.getByText('dave@example.com').count()).toBe(1);
    const button = confirm.getByRole('button', { name: 'Suspend Dave' });
    expect(await button.isDisabled()).toBe(true);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect(await row.locator('[data-account-status="invited"]').count()).toBe(1);

    await rowAction(page, 'Dave (dave@example.com)', 'Suspend');
    await confirm.getByLabel('Reason').fill('Left the company');
    await button.click();
    await row.locator('[data-account-status="suspended"]').waitFor();
    const suspended = await instance.pg.query<{ status: string }>(`select status from accounts where email = 'dave@example.com'`);
    expect(suspended.rows[0]?.status).toBe('suspended');

    await row.getByRole('button', { name: 'Reactivate' }).click();
    await row.locator('[data-account-status="invited"]').waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('service accounts: an owner creates a service account, issues a credential, and sees the secret once', async () => {
    const tab = await newTab();
    const { page } = tab;
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    // Each response of /v1 after the response of the issue, as text.
    const bodies: Promise<string>[] = [];
    let recording = false;
    page.on('response', (response) => {
      if (recording && new URL(response.url()).pathname.startsWith('/v1/')) bodies.push(response.text().catch(() => ''));
    });
    page.on('response', (response) => {
      if (response.request().method() === 'POST' && /^\/v1\/admin\/accounts\/[^/]+\/credentials$/.test(new URL(response.url()).pathname)) {
        recording = true;
      }
    });
    await page.goto('/sign-in');
    await signIn(page, instance.alice);
    await landingHeading(page).waitFor();
    await page.goto('/admin/people');
    await page.getByLabel('Show').selectOption('service');
    await page.getByRole('heading', { name: 'Create a service account' }).waitFor();
    expect(await page.getByRole('button', { name: 'Invite', exact: true }).count()).toBe(0);

    await page.getByLabel('Service name').fill('nightly-ci');
    await page.getByLabel('Name', { exact: true }).fill('Nightly CI');
    await page.getByLabel('reporter', { exact: true }).click();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const row = page.locator('tr', { hasText: 'nightly-ci' });
    await row.locator('[data-account-status="active"]').waitFor();
    await row.locator('[data-role="reporter"]').waitFor();
    await row.getByText('No active credential').waitFor();
    // A service account gets no invitation and shows no system role.
    expect(await row.getByRole('button', { name: 'New invitation' }).count()).toBe(0);
    expect(await page.getByRole('columnheader', { name: 'System role' }).count()).toBe(0);
    expect(await page.getByRole('columnheader', { name: 'Second factor' }).count()).toBe(0);

    await row.getByRole('button', { name: 'Issue a credential to Nightly CI' }).click();
    const dialog = page.getByRole('dialog', { name: 'The new credential of Nightly CI' });
    await dialog.waitFor();
    expect(await dialog.getByText('The console shows this secret only once.', { exact: false }).count()).toBe(1);
    const clientId = await dialog.getByLabel('Client ID', { exact: true }).inputValue();
    const secret = await dialog.getByLabel('Client secret', { exact: true }).inputValue();
    expect(clientId).not.toBe('');
    expect(secret.length).toBeGreaterThan(20);
    await dialog.getByRole('button', { name: 'Copy the client secret' }).click();
    await dialog.getByRole('button', { name: 'Copy the client secret' }).getByText('Copied').waitFor();
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe(secret);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    await row.getByText(clientId).waitFor();
    expect(await row.textContent()).toContain('Last used: never.');
    expect(await page.content()).not.toContain(secret);

    // A reload reads the accounts and the credentials again. No response holds the secret.
    await page.reload();
    await page.getByLabel('Show').selectOption('service');
    await row.getByText(clientId).waitFor();
    expect(await page.content()).not.toContain(secret);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of await Promise.all(bodies)) expect(body).not.toContain(secret);
    expect(tab.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('service accounts: a third credential shows the conflict message, and an owner revokes one after the confirmation', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/people');
    await page.getByLabel('Show').selectOption('service');
    await page.getByLabel('Service name').fill('backup-job');
    await page.getByLabel('Name', { exact: true }).fill('Backup job');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const row = page.locator('tr', { hasText: 'backup-job' });
    await row.locator('[data-account-status="active"]').waitFor();
    const issue = row.getByRole('button', { name: 'Issue a credential to Backup job' });
    const clientIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      await issue.click();
      const dialog = page.getByRole('dialog', { name: 'The new credential of Backup job' });
      clientIds.push(await dialog.getByLabel('Client ID', { exact: true }).inputValue());
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    }
    await expect.poll(() => row.locator('[data-credential-id]').count(), PAGE_WAIT).toBe(2);

    await issue.click();
    await page.getByText('Revoke one first.', { exact: false }).waitFor();
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await row.locator('[data-credential-id]').count()).toBe(2);

    // Cancel changes nothing.
    const [first] = clientIds as [string, string];
    await row.getByRole('button', { name: `Revoke the credential ${first}` }).click();
    const confirm = page.getByRole('dialog', { name: `Revoke the credential ${first}?` });
    await confirm.waitFor();
    expect(await confirm.textContent()).toContain('Backup job');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect(await row.locator('[data-credential-id]').count()).toBe(2);

    await row.getByRole('button', { name: `Revoke the credential ${first}` }).click();
    await confirm.getByRole('button', { name: 'Revoke the credential' }).click();
    await expect.poll(() => row.locator('[data-credential-id]').count(), PAGE_WAIT).toBe(1);
    expect(await row.textContent()).not.toContain(first);
    const { rows } = await instance.pg.query<{ revoked: boolean }>(
      'select revoked_at is not null as revoked from service_credentials where oauth_client_id = $1',
      [first],
    );
    expect(rows[0]?.revoked).toBe(true);

    // A suspension of a service account names its service name.
    await row.getByRole('button', { name: 'Suspend' }).click();
    const suspend = page.getByRole('dialog', { name: 'Suspend Backup job?' });
    expect(await suspend.textContent()).toContain('(backup-job)');
    await suspend.getByLabel('Reason').fill('Paused');
    await suspend.getByRole('button', { name: 'Suspend Backup job' }).click();
    await row.locator('[data-account-status="suspended"]').waitFor();
    await row.getByRole('button', { name: 'Reactivate' }).click();
    await row.locator('[data-account-status="active"]').waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('people: an owner removes a link of a different person after the confirmation, and then removes its block from the list', async () => {
    // `DELETE /v1/admin/links/<id>` takes only an ID in the format of identity.
    const id = `lnk_${ulid()}`;
    await instance.pg.query(
      `insert into linked_identities (id, account_id, provider, tenant, external_id, display_name, verified_via, verified_at)
       values ($1, $2, 'slack', 'slack-admin', 'U-admin', 'bob.admin', 'email-policy', now())`,
      [id, instance.bob.id],
    );
    const { page, problems, dialogs } = await signedIn(instance.alice);
    await page.goto('/admin/people');
    const row = page.locator('tr', { hasText: 'bob@example.com' });
    const item = row.locator(`[data-link-id="${id}"]`);
    await item.waitFor();
    expect(await item.textContent()).toContain('provider slack, tenant slack-admin, external ID U-admin');
    // The page asks for no value of a block by hand, and no text says "automatic link".
    expect(await page.getByLabel('External ID').count()).toBe(0);
    expect(await page.locator('main').textContent()).not.toContain('automatic link');

    // Cancel keeps the link.
    const remove = row.getByRole('button', { name: 'Remove the link of bob.admin from Bob' });
    await remove.click();
    const dialog = page.getByRole('dialog', { name: 'Remove the link of bob.admin?' });
    await dialog.getByText('Zelkova also blocks the link by email', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect(await item.count()).toBe(1);

    await remove.click();
    await dialog.getByRole('button', { name: 'Remove the link' }).click();
    await page.getByText('You removed the link of bob.admin.', { exact: false }).waitFor();
    await expect.poll(() => item.count()).toBe(0);
    expect((await instance.pg.query('select id from linked_identities where id = $1', [id])).rows).toEqual([]);
    const blocked = "select external_id from link_blocks where tenant = 'slack-admin'";
    expect((await instance.pg.query(blocked)).rows).toEqual([{ external_id: 'U-admin' }]);

    // The list names the chat account, the account of the removed link and the owner who removed it.
    const blocks = page.getByRole('region', { name: 'Chat accounts blocked from the link by email' });
    const block = blocks.locator('[data-block-external-id="U-admin"]');
    await block.waitFor();
    const text = await block.textContent();
    for (const part of ['bob.admin', 'provider slack, tenant slack-admin, external ID U-admin', 'bob@example.com', 'alice@example.com']) {
      expect(text).toContain(part);
    }

    // Cancel keeps the block.
    const unblock = block.getByRole('button', { name: 'Remove the block of bob.admin' });
    await unblock.click();
    const confirm = page.getByRole('dialog', { name: 'Remove the block of bob.admin?' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => confirm.count()).toBe(0);
    expect((await instance.pg.query(blocked)).rows).toHaveLength(1);

    await unblock.click();
    await confirm.getByRole('button', { name: 'Remove the block' }).click();
    await page.getByText('No block remains for the chat account provider slack, tenant slack-admin, external ID U-admin.').waitFor();
    await expect.poll(() => block.count()).toBe(0);
    expect((await instance.pg.query(blocked)).rows).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('people: a member who opens /admin/people sees the message with zelkova:accounts', async () => {
    const { page, problems } = await signedIn(instance.bob);
    expect(await navLinks(page).allTextContents()).not.toContain('People');
    await page.goto('/admin/people');
    await page.getByText('This needs a permission that you do not have: zelkova:accounts.').waitFor();
    expect(await page.getByRole('form').count()).toBe(0);
    expect(await page.getByText('Chat accounts blocked from the link by email').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('people: the Second factor column shows the passkeys and the authenticator app of each person, or None', async () => {
    const hugo = await invitePerson('hugo@example.com', 'Hugo');
    await instance.activate(hugo);
    await instance.pg.query(
      `insert into auth_passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up) values ('pk-hugo-1', 'key', $1, 'pk-hugo-1', 0, 'singleDevice', false)`,
      [hugo.id],
    );
    await instance.pg.query('update auth_users set two_factor_enabled = true where id = $1', [hugo.id]);

    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/people');
    await page.getByRole('columnheader', { name: 'Second factor' }).waitFor();
    const factors = (person: Person) => page.locator(`[data-account-id="${person.id}"] [data-factors]`);
    await factors(hugo).getByText('Passkey (1), Authenticator app').waitFor();
    expect(await factors(hugo).getAttribute('data-factors')).toBe('present');
    // The rule `identity.requireMfaForAdmins` is off on this instance, so the page marks no person.
    expect(await factors(instance.bob).textContent()).toBe('None');
    expect(await factors(instance.bob).getAttribute('data-factors')).toBe('none');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
  it('connections: an owner sees both parts with each section, and the data sources with their state', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Connections', { exact: true }).click();
    await page.getByRole('heading', { name: 'Connections', level: 1 }).waitFor();
    const sections = (part: string) => page.getByRole('region', { name: part }).getByRole('heading', { level: 3 }).allTextContents();
    expect(await sections(`${CONSOLE_TITLE} connects to`)).toEqual(['Website logins', 'Data sources', 'Chat services']);
    expect(await sections('Connected as you')).toEqual(['Connected clients', 'Chat accounts']);

    // The connections of access management show with their state.
    await page.locator('[data-connection="crm-db"] [data-connection-status="available"]').waitFor();
    const files = page.locator('[data-connection="files"]');
    await files.locator('[data-connection-status="unavailable"]').waitFor();
    expect(await files.textContent()).toContain('connection.files');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a data source opens its page, with its source, its operations and the access of its account', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/connections');
    await page.locator('[data-connection="crm-db"]').getByRole('link', { name: 'crm-db' }).click();
    await page.getByRole('heading', { name: 'crm-db', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/data-sources/crm-db');
    const source = await page.getByRole('region', { name: 'Source' }).textContent();
    for (const text of ['db.internal', '5432', 'connection.crm-db', 'Available']) expect(source).toContain(text);
    const find = page.locator('[data-source-operation="findAccount"]');
    expect(await find.textContent()).toContain('Readselect id, name, email\nfrom accounts');
    expect(await page.locator('[data-source-operation="addAccount"]').textContent()).toContain('Write');
    expect(await page.locator('[data-source-grant="public.accounts"]').textContent()).toContain('select, insert');
    expect(await page.locator('[data-source-grant="public.notes"]').textContent()).toContain('Row-level security limits the rows.');

    // An unavailable storage adapter still states its source.
    await page.getByRole('link', { name: 'Back to the connections' }).click();
    await page.locator('[data-connection="files"]').getByRole('link', { name: 'files' }).click();
    await page.getByRole('heading', { name: 'files', level: 1 }).waitFor();
    expect(await page.getByRole('region', { name: 'Source' }).textContent()).toContain('Reports');
    await page.getByText('can list, read, write and delete each file').waitFor();
    await page.getByText('The data source is unavailable, so the page cannot show the rights').waitFor();

    // An adapter with no description.
    await page.goto('/data-sources/portal-site');
    await page.getByText('The adapter does not state its source.').waitFor();
    await page.getByText('This adapter cannot read the rights of its account.').waitFor();
    await page.getByText('cannot read the operations of this adapter').waitFor();
    await page.getByRole('link', { name: 'Open the connection portal' }).waitFor();

    // The other states of the operations and of the rights.
    const states: [object, string][] = [
      [{ operations: [] }, 'The adapter lists no operation.'],
      [{ grants: { status: 'read', items: [], truncated: false } }, 'The account has no right on a table'],
      [{ grants: { status: 'read', items: [{ name: 'public.a', rights: ['select'], note: null }], truncated: true } }, 'The list shows only the first 1 items.'],
      [{ grants: { status: 'failed', errorCode: 'timeout' } }, 'The rights of the account did not load: timeout.'],
    ];
    for (const [change, text] of states) {
      await page.route('**/v1/admin/connections/crm-db', async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...((await response.json()) as object), ...change } });
      });
      await page.goto('/data-sources/crm-db');
      await page.getByText(text).waitFor();
      await page.unroute('**/v1/admin/connections/crm-db');
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: /admin/adapters and /admin/chat-services open their section of the Connections page', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.setViewportSize({ width: 1280, height: 400 });
    // The slow list of the browser connections comes last. It moves the sections below it down.
    await page.route('**/v1/browser-connections', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
    });
    for (const [path, hash, name] of [
      ['/admin/adapters', '#data-sources', 'Data sources'],
      ['/admin/chat-services', '#chat-services', 'Chat services'],
    ] as const) {
      await page.goto(path);
      await page.waitForURL((url) => url.pathname === '/connections' && url.hash === hash);
      await page.locator('[data-browser-connection]').first().waitFor();
      const top = async (): Promise<number> => (await page.getByRole('heading', { name, level: 3 }).boundingBox())?.y ?? -1;
      await expect.poll(async () => Math.abs(await top()), PAGE_WAIT).toBeLessThan(5);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('the credential of a new adapter registration shows once, and no later network response holds it', async () => {
    const tab = await newTab();
    const { page } = tab;
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    // Each response of /v1 after the response of the registration, as text.
    const bodies: Promise<string>[] = [];
    let recording = false;
    page.on('response', (response) => {
      if (recording && new URL(response.url()).pathname.startsWith('/v1/')) bodies.push(response.text().catch(() => ''));
    });
    page.on('response', (response) => {
      if (response.request().method() === 'POST' && new URL(response.url()).pathname === '/v1/admin/adapters') recording = true;
    });
    await page.goto('/sign-in');
    await signIn(page, instance.alice);
    await landingHeading(page).waitFor();
    await navLinks(page).getByText('Connections', { exact: true }).click();
    await page.getByRole('heading', { name: 'Chat services', level: 3 }).waitFor();

    await page.getByLabel('Name', { exact: true }).fill('slack-main');
    await page.getByLabel('Provider').fill('slack');
    await page.getByLabel('Tenant').fill('T-main');
    await page.getByLabel('Link by verified email automatically').click();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'The credential of slack-main' });
    await dialog.waitFor();
    expect(await dialog.getByText('The console shows this credential only once.', { exact: false }).count()).toBe(1);
    const credential = await dialog.getByLabel('Credential').inputValue();
    expect(credential).toMatch(/^zka_[A-Za-z0-9_-]+$/);
    await dialog.getByRole('button', { name: 'Copy' }).click();
    await dialog.getByRole('button', { name: 'Copied' }).waitFor();
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe(credential);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);

    const row = page.locator('tr', { hasText: 'slack-main' });
    await row.locator('[data-adapter-status="active"]').waitFor();
    expect(await row.textContent()).toContain('T-main');
    expect(await row.textContent()).toContain('Yes');
    expect(await page.content()).not.toContain(credential);

    // A reload and the list refresh read the registrations again. No response holds the credential.
    await page.reload();
    await row.locator('[data-adapter-status="active"]').waitFor();
    expect(await page.content()).not.toContain(credential);
    const secret = credential.slice('zka_'.length);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of await Promise.all(bodies)) expect(body).not.toContain(secret);
    expect(tab.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('adapters: an owner rotates a credential, and the old one fails at the next request of the adapter', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/connections');
    const credential = await registerAdapter(page, 'slack-rotate');
    await linkBob('slack-rotate', 'U-rotate');
    expect((await adapterMe(credential, 'U-rotate')).status).toBe(200);

    await rowAction(page, 'slack-rotate', 'Rotate');
    const dialog = page.getByRole('dialog', { name: 'The credential of slack-rotate' });
    await dialog.waitFor();
    const next = await dialog.getByLabel('Credential').inputValue();
    expect(next).not.toBe(credential);
    await page.keyboard.press('Escape');
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect(await page.content()).not.toContain(next);

    expect((await adapterMe(credential, 'U-rotate')).status).toBe(401);
    expect((await adapterMe(next, 'U-rotate')).status).toBe(200);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('adapters: an owner revokes a registration after the confirmation that names it', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/connections');
    const credential = await registerAdapter(page, 'slack-revoke');
    await linkBob('slack-revoke', 'U-revoke');
    const row = page.locator('tr', { hasText: 'slack-revoke' });

    // Cancel changes nothing.
    await rowAction(page, 'slack-revoke', 'Revoke');
    const confirm = page.getByRole('dialog', { name: 'Revoke slack-revoke?' });
    await confirm.waitFor();
    expect(await confirm.textContent()).toContain('slack-revoke (slack)');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect((await adapterMe(credential, 'U-revoke')).status).toBe(200);

    await rowAction(page, 'slack-revoke', 'Revoke');
    await confirm.getByRole('button', { name: 'Revoke slack-revoke' }).click();
    await row.locator('[data-adapter-status="revoked"]').waitFor();
    expect(await row.getByRole('button').count()).toBe(0);
    expect((await adapterMe(credential, 'U-revoke')).status).toBe(401);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('adapters: a failed refresh of the chat services keeps the list and the form, and shows the error above them', async () => {
    const { page, problems } = await signedIn(instance.alice);
    // The fake clock moves the list refresh forward, so the test does not wait for it.
    await page.clock.install();
    await page.goto('/connections');
    await registerAdapter(page, 'slack-refresh');
    await page.getByLabel('Name', { exact: true }).fill('slack-kept');

    // The server stops. Each list refresh fails with a network error.
    await page.route('**/v1/admin/adapters', (route) => route.abort('failed'));
    const alert = page.getByRole('alert').filter({ hasText: 'The console cannot reach Zelkova.' });
    await expect
      .poll(async () => {
        await page.clock.fastForward(5_000);
        return alert.count();
      })
      .toBe(1);
    expect(await page.getByLabel('Name', { exact: true }).inputValue()).toBe('slack-kept');
    expect(await page.locator('tr', { hasText: 'slack-refresh' }).count()).toBe(1);

    // The server is back. The next refresh removes the error.
    await page.unroute('**/v1/admin/adapters');
    await expect
      .poll(async () => {
        await page.clock.fastForward(5_000);
        return alert.count();
      })
      .toBe(0);
    expect(await page.getByLabel('Name', { exact: true }).inputValue()).toBe('slack-kept');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('adapters: the page shows the state of each adapter in the instance process (#845)', async () => {
    const { page, problems } = await signedIn(instance.alice);
    // The instance has no entry in chat.adapters, so the page shows no table of them.
    await page.goto('/connections');
    await page.getByRole('form', { name: 'Add a chat service' }).waitFor();
    const section = page.getByRole('region', { name: 'Adapters in the instance process' });
    expect(await section.count()).toBe(0);

    const inProcess = [
      { registration: 'slack-here', package: '@zelkovajs/adapter-slack', state: 'running', instance: 'instance-a', error: null },
      { registration: 'slack-there', package: '@zelkovajs/adapter-slack', state: 'running', instance: null, error: null },
      { registration: 'slack-off', package: '@zelkovajs/adapter-slack', state: 'off', instance: null, error: null },
      { registration: 'slack-failed', package: '@zelkovajs/adapter-slack', state: 'failed', instance: null, error: 'Slack is not available.' },
      { registration: 'slack-refused', package: '@zelkovajs/adapter-slack', state: 'refused', instance: null, error: 'Slack refused a token: invalid_auth.' },
    ];
    await page.route('**/v1/admin/adapters', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...((await response.json()) as object), inProcess } });
    });
    await page.reload();
    await section.waitFor();
    const state = (registration: string) => section.locator(`tr[data-in-process="${registration}"]`);
    expect(await state('slack-here').textContent()).toContain('Running on this instance (instance-a)');
    expect(await state('slack-there').textContent()).toContain('Running on a different instance');
    expect(await state('slack-off').textContent()).toContain('Off');
    expect(await state('slack-failed').textContent()).toContain('FailedSlack is not available.');
    expect(await state('slack-refused').textContent()).toContain('Token refusedSlack refused a token: invalid_auth.');
    await page.unroute('**/v1/admin/adapters');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: a member with no browser connection sees only Connected as you, also from the old addresses', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const requested: string[] = [];
    page.on('request', (request) => requested.push(new URL(request.url()).pathname));
    for (const path of ['/connections', '/admin/chat-services', '/admin/adapters']) {
      if (path === '/connections') await navLinks(page).getByText('Connections', { exact: true }).click();
      else await page.goto(path);
      await page.getByRole('region', { name: 'Connected as you' }).waitFor();
      expect(new URL(page.url()).pathname).toBe('/connections');
      await page.waitForLoadState('networkidle');
      expect(await page.getByRole('heading', { level: 2 }).allTextContents()).toEqual(['Connected as you']);
      expect(await page.getByRole('form').count()).toBe(0);
    }
    expect(requested.filter((path) => path.startsWith('/v1/admin/'))).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: a refresh of a list that fails does not scroll back to the section of the address', async () => {
    const { page } = await signedIn(instance.alice);
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.clock.install();
    let requests = 0;
    await page.route('**/v1/admin/connections', (route) => {
      requests += 1;
      return route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'Failed.' } } });
    });
    await page.goto('/connections#chat-services');
    const scrollY = () => page.evaluate('window.scrollY');
    await expect.poll(scrollY, PAGE_WAIT).toBeGreaterThan(0);
    await page.getByRole('region', { name: 'Data sources' }).getByRole('alert').waitFor();
    await page.evaluate('window.scrollTo(0, 0)');
    const before = requests;
    await expect
      .poll(async () => {
        await page.clock.fastForward(5_000);
        return requests;
      }, PAGE_WAIT)
      .toBeGreaterThan(before + 1);
    await page.getByRole('region', { name: 'Data sources' }).getByRole('alert').waitFor();
    expect(await scrollY()).toBe(0);
  }, BROWSER_TIMEOUT_MS);

  it('connections: a member sees the error when the browser connections do not load', async () => {
    const { page } = await signedIn(instance.bob);
    await page.clock.install();
    await page.route('**/v1/browser-connections', (route) =>
      route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'Failed.' } } }),
    );
    await page.goto('/connections');
    const logins = page.getByRole('region', { name: 'Website logins' });
    await logins.getByRole('alert').waitFor();
    expect(await page.getByRole('region', { name: 'Data sources' }).count()).toBe(0);

    // The next refresh gets no answer yet. The section stays during that try.
    await page.unroute('**/v1/browser-connections');
    let waiting = false;
    await page.route('**/v1/browser-connections', () => void (waiting = true));
    await expect
      .poll(async () => {
        await page.clock.fastForward(5_000);
        return waiting;
      }, PAGE_WAIT)
      .toBe(true);
    await logins.getByText('Loading', { exact: false }).waitFor();
  }, BROWSER_TIMEOUT_MS);

  it('connections: an application with no browser module shows no error', async () => {
    for (const person of [instance.bob, instance.alice]) {
      const { page } = await signedIn(person);
      await page.route('**/v1/browser-connections', (route) =>
        route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Not found.' } } }),
      );
      await page.goto('/connections');
      await page.getByRole('region', { name: 'Connected as you' }).waitFor();
      await page.waitForLoadState('networkidle');
      expect(await page.getByRole('alert').count()).toBe(0);
      expect(await page.locator('[data-connections-empty]').count()).toBe(person === instance.alice ? 1 : 0);
    }
  }, BROWSER_TIMEOUT_MS);

  it('a person without zelkova:secrets opens /admin/secrets and sees the message that names it, after a 403', async () => {
    // Each built-in administrator holds zelkova:secrets, and an application role grants no
    // zelkova: permission. So the test uses a member. The API refuses each caller without it the same way.
    const { page, problems } = await signedIn(instance.bob);
    const answer = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/admin/secrets');
    await page.goto('/admin/secrets');
    expect((await answer).status()).toBe(403);
    await page.getByText('This needs a permission that you do not have: zelkova:secrets.').waitFor();
    expect(await navLinks(page).allTextContents()).not.toContain('Secrets');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an owner changes the reference of the CRM password, no response or page holds a value, and the next CRM operation uses the new password with no restart', async () => {
    const { page, problems } = await signedIn(instance.alice);
    const NEW_PASSWORD = 'crm-password-2';
    expect(await instance.crmCredential()).not.toBe(NEW_PASSWORD);
    instance.secretStore.set('vault/crm-db-rotated', NEW_PASSWORD);
    const bodies: Promise<string>[] = [];
    page.on('response', (response) => bodies.push(response.text().catch(() => '')));
    const puts: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT') puts.push(request.postDataJSON());
    });

    await navLinks(page).getByText('Secrets', { exact: true }).click();
    await page.getByRole('heading', { name: 'Secrets', level: 1 }).waitFor();
    const row = page.locator('[data-secret="connection.crm-db"]');
    await row.locator('[data-secret-ref]').waitFor();
    // #883: a secret has no kind, so the page shows none.
    expect(await page.getByLabel('Kind', { exact: true }).count()).toBe(0);
    expect(await row.locator('[data-secret-users]').textContent()).toBe('adapter:crm-db');
    await rowAction(page, 'connection.crm-db', 'Change');
    // The action moves the focus to the reference, and the closed menu keeps that focus.
    const reference = page.getByLabel('Reference', { exact: true });
    await expect.poll(() => page.evaluate('document.activeElement?.id')).toBe(await reference.getAttribute('id'));
    expect(await page.getByLabel('Name', { exact: true }).inputValue()).toBe('connection.crm-db');
    await page.getByLabel('Reference', { exact: true }).fill('vault/crm-db-rotated');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Zelkova saved the reference of connection.crm-db.').waitFor();
    await row.getByText('vault/crm-db-rotated').waitFor();
    // The page sent the reference, not a value.
    expect(puts).toEqual([{ ref: 'vault/crm-db-rotated' }]);

    // The next operation of the CRM connection uses the new password. Nothing restarted.
    await expect.poll(() => instance.crmCredential()).toBe(NEW_PASSWORD);
    await page.reload();
    await row.locator('[data-last-read="ok"]').waitFor();

    // No network response and no page holds a value of the secret store.
    const texts = await Promise.all(bodies);
    const content = await page.content();
    for (const value of [CRM_PASSWORD, NEW_PASSWORD, FAKE_CLIENT_SECRET]) {
      expect(texts.filter((text) => text.includes(value)), value).toEqual([]);
      expect(content, value).not.toContain(value);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('secrets: an owner sees the secret store, reloads after a change in it, sees a failed read, and deletes a secret only when no module uses it', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/secrets');
    await page.getByRole('heading', { name: 'Secrets', level: 1 }).waitFor();
    expect(await page.locator('[data-store-id]').textContent()).toBe('fake');
    await page.locator('[data-store-state="ok"]').waitFor();
    // The instance opens the store with the env provider. The page shows its ID, not a key.
    expect(await page.locator('[data-master-key-provider="env"]').textContent()).toBe('env');
    // Each row names who changed the secret last.
    expect(await page.locator('[data-secret="identity.link.slack"]').textContent()).toContain(instance.alice.id);

    // A new secret whose reference has no value yet shows the code of the failed read.
    await page.getByLabel('Name', { exact: true }).fill('model.extra');
    await page.getByLabel('Reference', { exact: true }).fill('vault/model.extra');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const extra = page.locator('[data-secret="model.extra"]');
    await extra.locator('[data-last-read="failed"]').getByText('not_found').waitFor();
    await extra.getByText('This instance has no value.').waitFor();
    expect(await extra.locator('[data-secret-users]').textContent()).toBe('Not used');

    // The value appears in the secret store. Reload reads it, and the page names the changed secret.
    instance.secretStore.set('vault/model.extra', 'model-key-1');
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await page.getByText('The value of these secrets changed on this instance: model.extra.').waitFor();
    await extra.locator('[data-last-read="ok"]').waitFor();

    // The value goes away. The old value stays in use, and the page says so.
    instance.secretStore.delete('vault/model.extra');
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await page.getByText('No value changed on this instance.').waitFor();
    await extra.getByText('The old value stays in use.').waitFor();
    expect(await extra.locator('[data-last-read="failed"]').textContent()).toContain('not_found');

    // The store refuses to delete a secret in use, and the page names its users.
    await rowAction(page, 'connection.crm-db', 'Delete');
    const inUse = page.getByRole('dialog', { name: 'Delete connection.crm-db?' });
    await inUse.getByRole('button', { name: 'Delete connection.crm-db', exact: true }).click();
    await page.getByText('Zelkova cannot delete connection.crm-db, because these modules use it: adapter:crm-db.').waitFor();
    expect(await page.locator('[data-secret="connection.crm-db"]').count()).toBe(1);

    // A delete needs the confirmation that names the secret. Cancel deletes nothing.
    await rowAction(page, 'model.extra', 'Delete');
    const confirm = page.getByRole('dialog', { name: 'Delete model.extra?' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => confirm.count()).toBe(0);
    expect(await extra.count()).toBe(1);
    await rowAction(page, 'model.extra', 'Delete');
    await confirm.getByRole('button', { name: 'Delete model.extra', exact: true }).click();
    await page.getByText('Zelkova deleted the secret model.extra.').waitFor();
    await expect.poll(() => extra.count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('secrets: with the env store, the page takes a reference and has no value field', async () => {
    const { page, problems } = await signedIn(instance.alice);
    // A route of the browser gives the ID of the `env` store, as an instance with ZELKOVA_SECRET_STORE=env does.
    await page.route('**/v1/admin/secrets', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { store: object };
      await route.fulfill({ response, json: { ...body, store: { ...body.store, id: 'env' } } });
    });
    await page.goto('/admin/secrets');
    await page.locator('[data-store-id]').getByText('env', { exact: true }).waitFor();
    await page.getByLabel('Reference', { exact: true }).waitFor();
    expect(await page.getByLabel('Value', { exact: true }).count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('models: an owner allows a model, sets and removes a budget for an account, and reads the usage of a month', async () => {
    // Bob made two successful calls of `default` and one failed call this month.
    const call = async (cost: number, errorCode: string | null) =>
      instance.pg.query(
        `insert into model_calls (id, account_id, purpose, model, input_tokens, output_tokens, cost_usd, duration_ms, error_code, created_at, purge_after)
         values ($1, $2, 'chat', 'default', $3, $3, $4, 1, $5, now(), now() + interval '13 months')`,
        [`mcall_${ulid()}`, instance.bob.id, errorCode === null ? 100 : 0, cost, errorCode],
      );
    await call(0.25, null);
    await call(0.5, null);
    await call(0, 'rate_limited');

    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Models', { exact: true }).click();
    await page.getByRole('heading', { name: 'Models', level: 1 }).waitFor();

    // A new model is not allowed. The notice at the top names each model that is not allowed,
    // and the badge of each one has the destructive style.
    const notice = page.getByRole('alert').filter({ hasText: 'Runs cannot use some models' });
    expect(await notice.textContent()).toContain('These models are not allowed: default, fast.');
    expect(await notice.textContent()).toContain('fails with model_not_allowed');
    const model = page.locator('[data-model="default"]');
    const notAllowed = model.locator('[data-model-allowed="false"]');
    await notAllowed.waitFor();
    expect(await notAllowed.textContent()).toBe('Not allowed');
    expect(await notAllowed.getAttribute('data-variant')).toBe('destructive');
    expect(await model.textContent()).toContain('Input $3.00, output $15.00');
    expect(await model.locator('[data-model-status="available"]').textContent()).toBe('Connected');

    // The owner allows the model, and the setting changes in the store. The notice then names only `fast`.
    await page.getByRole('button', { name: 'Allow default', exact: true }).click();
    await model.locator('[data-model-allowed="true"]').waitFor();
    expect(await model.locator('[data-model-allowed="true"]').getAttribute('data-variant')).toBe('secondary');
    const { rows } = await instance.pg.query<{ allowed: boolean }>(`select allowed from model_settings where name = 'default'`);
    expect(rows).toEqual([{ allowed: true }]);
    await page.locator('[data-models-not-allowed="fast"]').waitFor();
    expect(await notice.textContent()).toContain('These models are not allowed: fast.');
    expect(await page.locator('[data-model="fast"] [data-model-status="unavailable"]').textContent()).toBe('Not connected');

    // A target that is not an account shows a message. Then the owner sets a budget for Bob.
    const form = page.getByRole('form', { name: 'Set a budget' });
    await form.getByLabel('Scope').selectOption('account');
    await form.getByLabel('Target').fill('acc_unknown');
    await form.getByLabel('Limit in USD').fill('12.5');
    await form.getByRole('button', { name: 'Set the budget' }).click();
    await page.getByText('No account or workflow has the target acc_unknown.').waitFor();
    await form.getByLabel('Target').fill(instance.bob.id);
    await form.getByRole('button', { name: 'Set the budget' }).click();
    const budget = page.locator(`[data-budget="account/${instance.bob.id}"]`);
    await budget.waitFor();
    expect(await budget.textContent()).toContain('$12.50');
    await expect.poll(() => page.getByText('No account or workflow has the target').count()).toBe(0);

    // The usage of this month, by account and then by model. Each failed call counts too.
    const byAccount = page.locator(`[data-usage="${instance.bob.id}"]`);
    await byAccount.waitFor();
    expect(await byAccount.locator('td').allTextContents()).toEqual([instance.bob.id, '$0.75', '200', '200', '0', '3', '1']);
    await page.getByLabel('Group by').selectOption('model');
    await page.locator('[data-usage="default"]').waitFor();
    expect(await page.locator('[data-usage="default"] td').allTextContents()).toEqual(['default', '$0.75', '200', '200', '0', '3', '1']);
    // The month before has no call.
    const now = new Date();
    const before = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    await page.getByLabel('Month (UTC)').fill(before);
    await page.getByText(`No model call in ${before}.`).waitFor();

    // The owner removes the budget.
    await page.getByRole('button', { name: `Remove the budget account ${instance.bob.id}` }).click();
    await expect.poll(() => budget.count(), PAGE_WAIT).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('models: a member who opens /admin/models sees the message with zelkova:models', async () => {
    const { page, problems } = await signedIn(instance.bob);
    expect(await navLinks(page).allTextContents()).not.toContain('Models');
    await page.goto('/admin/models');
    await page.getByText('This needs a permission that you do not have: zelkova:models.').waitFor();
    expect(await page.getByText('This needs a permission').count()).toBe(1);
    expect(await page.getByRole('form').count()).toBe(0);
    expect(await page.getByRole('table').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('roles: an owner sees each role of the roles file with its permissions and the accounts that hold it', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Roles', { exact: true }).click();
    await page.getByRole('heading', { name: 'Roles', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/admin/roles');

    // The roles are in name order. Each row names its permissions and its accounts.
    const rows = page.locator('[data-role]');
    await expect.poll(async () => Promise.all((await rows.all()).map((item) => item.getAttribute('data-role'))), PAGE_WAIT).toEqual(['approver', 'payroll', 'reporter']);
    const reporter = page.locator('[data-role="reporter"]');
    expect(await reporter.textContent()).toContain('reports:run');
    await reporter.locator(`[data-holder="${instance.alice.id}"]`).waitFor();
    await reporter.locator(`[data-holder="${instance.bob.id}"]`).waitFor();
    expect(await page.locator(`[data-role="approver"] [data-holder="${instance.bob.id}"]`).count()).toBe(1);
    expect(await page.locator('[data-role="approver"] [data-holder]').count()).toBe(1);
    // The page only reads: it has no form and no button.
    expect(await page.getByRole('main').getByRole('form').count()).toBe(0);
    expect(await page.getByRole('main').getByRole('button').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('data contexts: an owner sees each context with its restriction and operations, and each tool', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Data contexts', { exact: true }).click();
    await page.getByRole('heading', { name: 'Data contexts', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/admin/contexts');

    // The contexts are in name order. Only crm is restricted, to the model default.
    const sections = page.locator('[data-context]');
    await expect.poll(async () => Promise.all((await sections.all()).map((item) => item.getAttribute('data-context'))), PAGE_WAIT).toEqual(['archive', 'crm']);
    expect(await page.locator('[data-context="crm"] [data-context-restriction]').getAttribute('data-context-restriction')).toBe('default');
    expect(await page.locator('[data-context="archive"] [data-context-restriction]').getAttribute('data-context-restriction')).toBe('none');
    expect(await page.locator('[data-operation="crm.customerByEmail"] td').allTextContents()).toEqual(['customerByEmail', 'crm:read', 'Read', 'Fail']);
    expect(await page.locator('[data-operation="archive.files"] td').allTextContents()).toEqual(['files', 'archive:read', 'Read', 'Partial result']);
    expect(await page.locator('[data-tool="lookup_customer"] td').allTextContents()).toEqual([
      'lookup_customer',
      'Find a customer by email address',
      'Read',
      'crm:read',
      'Yes',
    ]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('system: an owner sees the master key provider, the last migration, the run counts and each instance with its state and logger health', async () => {
    const health = { status: 'degraded', buffered: 4, droppedLast5m: 9, lastWriteError: { at: '2026-12-01T00:00:00.000Z', error: 'timeout' } };
    await instance.pg.query(
      `insert into instances (id, host, version, started_at, last_seen_at, stopped_at, running, logger) values
        ('sys-live', 'host-a', '1.2.0', now() - interval '1 hour', now(), null, 2, $1::jsonb),
        ('sys-lost', 'host-b', '1.1.0', now() - interval '2 hours', now() - interval '10 minutes', null, 1, null)
        on conflict (id) do nothing`,
      [JSON.stringify(health)],
    );
    const { rows } = await instance.pg.query<{ id: string }>('select id from schema_migrations order by applied_at desc, id desc limit 1');
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('System', { exact: true }).click();
    await page.getByRole('heading', { name: 'System', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/admin/system');

    // The page shows the ID of the provider and of the last migration, never a key.
    expect(await page.locator('[data-master-key-provider]').textContent()).toBe('env');
    expect(await page.locator('[data-last-migration]').getAttribute('data-last-migration')).toBe(rows[0]!.id);
    const { rows: counts } = await instance.pg.query<{ n: number }>(`select count(*)::int as n from runs where status = 'succeeded'`);
    await expect.poll(() => page.locator('[data-run-count="succeeded"]').textContent(), PAGE_WAIT).toBe(String(counts[0]!.n));
    expect(await page.locator('[data-oldest-queued]').textContent()).not.toBe('');

    const live = page.locator('[data-instance="sys-live"]');
    expect(await live.locator('[data-instance-state]').getAttribute('data-instance-state')).toBe('live');
    expect(await live.locator('[data-logger-status]').getAttribute('data-logger-status')).toBe('degraded');
    expect(await live.textContent()).toContain('4 buffered, 9 dropped in 5 min');
    expect(await live.textContent()).toContain('Last failed write: timeout');
    expect(await page.locator('[data-instance="sys-lost"] [data-instance-state]').getAttribute('data-instance-state')).toBe('lost');
    // The page only reads: it has no form and no button.
    expect(await page.getByRole('main').getByRole('form').count()).toBe(0);
    expect(await page.getByRole('main').getByRole('button').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('roles, data contexts and system: a member does not see the pages, and the API refuses them', async () => {
    const { page, problems } = await signedIn(instance.bob);
    const links = await navLinks(page).allTextContents();
    expect(links).not.toContain('Roles');
    expect(links).not.toContain('Data contexts');
    expect(links).not.toContain('System');
    await page.goto('/admin/roles');
    await page.getByText('This needs a permission that you do not have: zelkova:roles.').waitFor();
    expect(await page.getByRole('table').count()).toBe(0);
    await page.goto('/admin/contexts');
    await page.getByText('You do not have the permission for this action.').waitFor();
    expect(await page.getByRole('table').count()).toBe(0);
    expect(await page.locator('[data-context]').count()).toBe(0);
    await page.goto('/admin/system');
    await page.getByText('You do not have the permission for this action.').waitFor();
    expect(await page.locator('[data-master-key-provider]').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an approver opens the inbox and approves, and the run continues, recorded as answered by them', async () => {
    const { id, waitId } = await aliceWaitingRun();

    // The starter sees the question as text, and no form: the rule of the wait excludes her.
    const starter = await signedIn(instance.alice);
    await starter.page.goto(`/runs/${encodeURIComponent(id)}`);
    const starterQuestion = starter.page.locator('[data-wait-question]');
    await expect.poll(() => starterQuestion.textContent(), PAGE_WAIT).toBe(APPROVAL_TEXT);
    await starter.page.getByText('You cannot answer this question.', { exact: false }).waitFor();
    expect(await starter.page.getByRole('button', { name: 'Send the answer' }).count()).toBe(0);
    expect(await starter.page.locator('main b').count()).toBe(0);

    // Home shows the count of the runs that wait for Bob.
    const { page, problems, dialogs } = await signedIn(instance.bob);
    await navLinks(page).getByText('Home').click();
    const count = page.locator('[data-waiting-count]');
    await expect.poll(async () => (await count.getAttribute('data-waiting-count')) ?? '0', PAGE_WAIT).not.toBe('0');

    await navLinks(page).getByText('Inbox').click();
    await page.getByRole('heading', { name: 'Inbox', level: 1 }).waitFor();
    const row = page.locator('tr', { has: page.getByRole('link', { name: `Answer the question of run ${id}` }) });
    await expect.poll(() => row.getByRole('cell').first().textContent(), PAGE_WAIT).toBe(APPROVAL_TEXT);
    expect(await page.locator('main b').count()).toBe(0);
    await row.getByRole('link', { name: `Answer the question of run ${id}` }).click();

    // The approver sees the question and the form, and not the result.
    await page.waitForURL((url) => url.pathname === `/runs/${id}`);
    await expect.poll(() => page.locator('[data-wait-question]').textContent(), PAGE_WAIT).toBe(APPROVAL_TEXT);
    expect(await page.getByRole('region', { name: 'Result' }).count()).toBe(0);
    await page.getByLabel('approve').check();
    await page.getByLabel('note').fill('Looks good.');
    const sent = page.waitForRequest((request) => request.url().endsWith(`/v1/runs/${id}/answer`));
    await page.getByRole('button', { name: 'Send the answer' }).click();
    expect((await sent).postDataJSON()).toEqual({ waitId, value: { approve: true, note: 'Looks good.' } });
    await page.locator('[data-answer-notice="answered"]').waitFor();
    expect(await waitRow(waitId)).toEqual({ status: 'answered', answered_by: instance.bob.id });

    // The workflow wakes, and the run continues. The starter sees the change without a reload.
    await instance.resume(id, waitId);
    await starter.page.locator('[data-run-status="running"]').waitFor({ timeout: 5_000 });
    await expect.poll(() => starter.page.locator('[data-wait-question]').count(), PAGE_WAIT).toBe(0);
    // Bob cannot see the run after the answer, so his page keeps the notice in place of "Not found or not yours".
    await page.getByText('Only the starter of the run and an administrator can see the run after the answer.').waitFor();
    expect(await page.getByText('Not found or not yours.').count()).toBe(0);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
    expect(starter.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('409: a different answer closes the wait first, and the page reloads the run and tells the person', async () => {
    const { id, waitId } = await aliceWaitingRun();
    const { page, problems } = await signedIn(instance.bob);
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    await page.getByLabel('approve').check();

    // A different session answers first.
    const cookie = await instance.sessionCookie(instance.bob);
    const first = await fetch(`${instance.url}/v1/runs/${id}/answer`, {
      method: 'POST',
      headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ waitId, value: { approve: false } }),
    });
    expect(first.status).toBe(200);

    const conflict = page.waitForResponse((response) => response.url().endsWith(`/v1/runs/${id}/answer`));
    await page.getByRole('button', { name: 'Send the answer' }).click();
    expect((await conflict).status()).toBe(409);
    await page.locator('[data-answer-notice="conflict"]').waitFor();
    await page.getByText('A different person answered this question first', { exact: false }).waitFor();
    // The reload removed the form.
    await expect.poll(() => page.getByRole('button', { name: 'Send the answer' }).count()).toBe(0);
    expect(await page.getByText('Not found or not yours.').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a question in Markdown shows as formatted text, without raw HTML, script or an unsafe link', async () => {
    const { id } = await aliceWaitingRun(MARKDOWN_APPROVAL);
    const { page, problems, dialogs } = await signedIn(instance.bob);

    // The inbox renders the question.
    await page.goto('/inbox');
    const row = page.locator('tr', { has: page.getByRole('link', { name: `Answer the question of run ${id}` }) });
    const cell = row.locator('[data-inbox-question]');
    await cell.getByRole('heading', { name: 'Sales of 2026-10' }).waitFor();
    expect(await cell.locator('strong').textContent()).toBe('42');

    // The page of the run renders the question.
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    const question = page.locator('[data-wait-question]');
    await question.getByRole('heading', { name: 'Sales of 2026-10' }).waitFor();
    expect(await question.getByRole('cell', { name: 'Acme' }).count()).toBe(1);
    expect(await question.getByRole('link', { name: 'Docs' }).getAttribute('href')).toBe('https://zelkovajs.com/');
    expect(await question.getByRole('link', { name: 'Open' }).count()).toBe(0);
    expect(await question.locator('a', { hasText: 'Open' }).getAttribute('href')).toBeNull();
    expect(await page.locator('main script, main img, main iframe').count()).toBe(0);
    expect(await question.textContent()).not.toContain('alert');
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('the inbox shows a message when no run waits for the person', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Home').click();
    await page.locator('[data-waiting-count="0"]').waitFor();
    await navLinks(page).getByText('Inbox').click();
    await page.getByText('No run waits for your answer.', { exact: true }).first().waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
  it('consent: a person signs in from /auth/oauth2/authorize, unticks one permission and allows, and the grant holds the ticked list', async () => {
    // A second role gives Bob a second namespace: finance:run beside reports:run and reports:approve.
    await instance.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'payroll', $2)`, [
      instance.bob.id,
      instance.alice.id,
    ]);
    try {
      const { page, problems, dialogs } = await newTab();
      const callback = await clientCallback(page);
      await page.goto(authorizeUrl(OAUTH_CLIENTS.allow));
      await page.waitForURL((url) => url.pathname === '/sign-in');
      await signIn(page, instance.bob);

      await page.getByRole('heading', { name: 'Connect a client', level: 1 }).waitFor();
      expect(new URL(page.url()).pathname).toBe('/consent');
      await page.getByText(OAUTH_CLIENTS.allow, { exact: true }).waitFor();
      expect(await page.getByText('Allow test client', { exact: true }).count()).toBe(1);
      await page.getByText(`${instance.url}/v1`, { exact: true }).waitFor();
      await page.getByText('127.0.0.1:43117', { exact: true }).waitFor();
      // The checklist groups the permissions by namespace, and each one is ticked.
      expect(await page.getByRole('region', { name: 'finance' }).getByRole('checkbox').count()).toBe(1);
      expect(await page.getByRole('region', { name: 'reports' }).getByRole('checkbox').count()).toBe(2);
      for (const box of await page.getByRole('checkbox').all()) expect(await box.getAttribute('aria-checked')).toBe('true');

      await page.getByRole('checkbox', { name: 'finance:run' }).click();
      expect(await page.getByRole('checkbox', { name: 'finance:run' }).getAttribute('aria-checked')).toBe('false');
      await page.getByRole('button', { name: 'Allow' }).click();

      const back = await callback.opened;
      expect(`${back.origin}${back.pathname}`).toBe(OAUTH_REDIRECT_URI);
      expect(back.searchParams.get('code')).toBeTruthy();
      expect(back.searchParams.get('state')).toBe('state-1');
      expect(await grantScopes(instance.bob.id, OAUTH_CLIENTS.allow)).toEqual([['reports:approve', 'reports:run']]);
      expect(dialogs).toEqual([]);
      expect(problems).toEqual([]);
    } finally {
      await instance.pg.query(`delete from role_assignments where account_id = $1 and role = 'payroll'`, [instance.bob.id]);
    }
  }, BROWSER_TIMEOUT_MS);

  it('consent: a person denies, the client gets access_denied, and no grant exists', async () => {
    const { page, problems } = await newTab();
    const callback = await clientCallback(page);
    await page.goto(authorizeUrl(OAUTH_CLIENTS.deny));
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signIn(page, instance.bob);
    await page.getByRole('heading', { name: 'Connect a client', level: 1 }).waitFor();
    await page.getByRole('button', { name: 'Deny' }).click();

    const back = await callback.opened;
    expect(`${back.origin}${back.pathname}`).toBe(OAUTH_REDIRECT_URI);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('state-1');
    expect(back.searchParams.get('code')).toBeNull();
    expect(await grantScopes(instance.bob.id, OAUTH_CLIENTS.deny)).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('consent: the page shows the client name as text, loads no logo, and shows no zelkova: permission', async () => {
    const { page, problems, dialogs } = await signedIn(instance.alice);
    const requested: string[] = [];
    page.on('request', (request) => requested.push(request.url()));
    const callback = await clientCallback(page);
    // Alice has a session, so the authorization opens /consent at once.
    await page.goto(authorizeUrl(OAUTH_CLIENTS.hostile));
    await page.getByRole('heading', { name: 'Connect a client', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/consent');
    await page.getByText('<img src=x onerror="alert(1)">Hostile client', { exact: true }).waitFor();
    await page.getByText(`asks for access to ${CONSOLE_TITLE} as you.`, { exact: false }).waitFor();
    expect(await page.locator('main img, main a').count()).toBe(0);
    // Alice is an owner. Her zelkova: permissions never go to a client, so the page does not list them.
    expect(await page.getByRole('checkbox').count()).toBe(1);
    await page.getByRole('checkbox', { name: 'reports:run' }).waitFor();
    expect(await page.getByText(/zelkova:/).count()).toBe(0);

    await page.getByRole('button', { name: 'Allow' }).click();
    const back = await callback.opened;
    expect(back.searchParams.get('code')).toBeTruthy();
    // Alice kept each permission, so the grant follows her roles.
    expect(await grantScopes(instance.alice.id, OAUTH_CLIENTS.hostile)).toEqual([null]);
    expect(requested.filter((url) => url.includes('evil.example'))).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('consent: a changed signed query on /sign-in shows a message, and /consent without a request shows a message', async () => {
    const { page } = await newTab();
    await page.goto(`/sign-in?client_id=${encodeURIComponent(OAUTH_CLIENTS.allow)}&exp=9999999999&sig=forged`);
    await signIn(page, instance.bob);
    await page.getByText('The connection request of the client changed or expired. Start the connection in the client again.').waitFor();
    expect(new URL(page.url()).pathname).toBe('/sign-in');

    // A plain sign-in from this tab signs in, and /consent without a signed query explains the problem.
    await page.goto('/sign-in');
    await signIn(page, instance.bob);
    await landingHeading(page).waitFor();
    await page.goto('/consent');
    await page.getByText('This page needs a connection request from a client. Start the connection in the client.').waitFor();
  }, BROWSER_TIMEOUT_MS);

  it('my account: Bob sees his profile, and on Connections he sees only his own grants, revokes one after the confirmation, and its token gets 401', async () => {
    // Earlier tests possibly gave Bob other grants. This test needs one grant only, so it revokes the others first.
    await instance.pg.query('update client_grants set revoked_at = now() where account_id = $1 and revoked_at is null', [instance.bob.id]);
    const tokens = await requestAccessToken(instance.url, {
      email: instance.bob.email,
      password: PASSWORD,
      clientId: OAUTH_CLIENTS.revoke,
      resource: 'v1',
    });
    const bearerMe = (): Promise<Response> =>
      fetch(`${instance.url}/v1/me`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
    expect((await bearerMe()).status).toBe(200);
    // Alice has a grant too. Bob must not see it.
    await requestAccessToken(instance.url, { email: instance.alice.email, password: PASSWORD, clientId: OAUTH_CLIENTS.listed });

    const { page, problems, dialogs } = await signedIn(instance.bob);
    await page.getByRole('banner').getByRole('link', { name: 'My account' }).click();
    await page.getByRole('heading', { name: 'My account', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/account');

    const profile = page.getByRole('region', { name: 'Profile' });
    await profile.getByText(instance.bob.email, { exact: true }).waitFor();
    expect(await profile.locator('[data-system-role]').textContent()).toBe('member');
    expect((await profile.locator('[data-role]').allTextContents()).sort()).toEqual(['approver', 'reporter']);
    const permissions = page.getByRole('region', { name: 'Permissions' });
    expect(await permissions.getByRole('region', { name: 'reports' }).getByRole('listitem').allTextContents()).toEqual([
      'reports:approve',
      'reports:run',
    ]);

    // My account links to the grants. It does not show them.
    expect(await page.getByRole('region', { name: 'Connected clients' }).count()).toBe(0);
    await page.getByRole('link', { name: 'Open Connected as you' }).click();
    await page.getByRole('heading', { name: 'Connections', level: 1 }).waitFor();
    expect(new URL(page.url()).hash).toBe('#connected-as-you');
    // Bob has no browser connection. He also opens the page from the menu.
    await navLinks(page).getByText('Home').click();
    await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    await navLinks(page).getByText('Connections', { exact: true }).click();
    await page.getByRole('heading', { name: 'Connections', level: 1 }).waitFor();
    const grants = page.getByRole('region', { name: 'Connected clients' });
    const row = grants.locator('[data-grant-id]');
    await row.first().waitFor();
    await grants.getByText(`These clients have access to ${CONSOLE_TITLE} as you.`, { exact: false }).waitFor();
    expect(await row.count()).toBe(1);
    expect(await row.getByText('Revoke test client', { exact: true }).count()).toBe(1);
    expect(await row.getByText(OAUTH_CLIENTS.revoke, { exact: true }).count()).toBe(1);
    expect(await row.locator('[data-grant-scope="all"]').textContent()).toBe('All your permissions');
    expect(await grants.getByText('Listed test client').count()).toBe(0);

    // The first confirmation keeps the access. The grant stays.
    await row.getByRole('button', { name: 'Revoke the access of Revoke test client' }).click();
    const dialog = page.getByRole('dialog', { name: 'Revoke the access of Revoke test client?' });
    await dialog.getByText(`The client Revoke test client (${OAUTH_CLIENTS.revoke}) loses its access to ${CONSOLE_TITLE} at once.`).waitFor();
    await dialog.getByRole('button', { name: 'Keep the access' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect((await bearerMe()).status).toBe(200);

    await row.getByRole('button', { name: 'Revoke the access of Revoke test client' }).click();
    await dialog.getByRole('button', { name: 'Revoke the access' }).click();
    await grants.getByText('No client has access to your account.').waitFor();
    await grants.getByText('You revoked the access of Revoke test client.').waitFor();
    expect(await row.count()).toBe(0);

    // The next call of the client gets 401.
    expect((await bearerMe()).status).toBe(401);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: a hostile client name shows as text in the list and in the confirmation, and the page loads no logo', async () => {
    const { page, problems, dialogs } = await signedIn(instance.alice);
    const requested: string[] = [];
    page.on('request', (request) => requested.push(request.url()));
    await requestAccessToken(instance.url, { email: instance.alice.email, password: PASSWORD, clientId: OAUTH_CLIENTS.named });
    await page.goto('/connections');
    const hostile = '<img src=x onerror="alert(1)">Hostile client';
    const grants = page.getByRole('region', { name: 'Connected clients' });
    await grants.getByText(hostile, { exact: true }).first().waitFor();
    expect(await grants.locator('img, a').count()).toBe(0);

    const row = grants.locator('[data-grant-id]').filter({ hasText: OAUTH_CLIENTS.named });
    await row.getByRole('button', { name: `Revoke the access of ${hostile}` }).click();
    const dialog = page.getByRole('dialog', { name: `Revoke the access of ${hostile}?` });
    await dialog.waitFor();
    expect(await dialog.locator('img, a').count()).toBe(0);
    await dialog.getByRole('button', { name: 'Keep the access' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect(requested.filter((url) => url.includes('evil.example'))).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
  it('link: a person without a session opens a link URL, signs in, confirms, and sends the six-digit code to the bot', async () => {
    const adapter = await adapterId('slack-link');
    const path = await linkPath(adapter, 'U-link', 'bob.slack');
    const { page, problems, dialogs } = await newTab();
    await page.goto(path);
    await page.waitForURL((url) => url.pathname === '/sign-in');
    expect(new URL(page.url()).searchParams.get('return')).toBe(path);
    await signIn(page, instance.bob);

    await page.getByRole('heading', { name: 'Link a chat account', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe(path);
    await page.getByText('The chat account bob.slack on slack asks for a link to your Zelkova account.').waitFor();
    await page.getByRole('button', { name: 'This account is mine. Link it' }).click();
    const code = (await page.locator('[data-link-code]').textContent()) ?? '';
    expect(code).toMatch(/^\d{6}$/);
    await page.getByText('Send this code to the bot from the same chat account:').waitFor();

    // The code stays only while the page shows. After the person leaves and comes back, the page asks again.
    await page.getByRole('banner').getByRole('link', { name: 'My account' }).click();
    await page.getByRole('heading', { name: 'My account', level: 1 }).waitFor();
    expect(await page.content()).not.toContain(code);
    await page.goBack();
    await page.getByRole('button', { name: 'This account is mine. Link it' }).waitFor();
    expect(await page.locator('[data-link-code]').count()).toBe(0);
    expect(await page.content()).not.toContain(code);

    // The bot passes the code from the same platform user, and identity links the chat account to Bob.
    expect(await instance.identity.links.confirmFromChannel(adapter, 'U-link', code)).toBe('linked');
    const { rows } = await instance.pg.query<{ account_id: string; verified_via: string }>(
      'select account_id, verified_via from linked_identities where tenant = $1 and external_id = $2',
      ['slack-link', 'U-link'],
    );
    expect(rows).toEqual([{ account_id: instance.bob.id, verified_via: 'channel-code' }]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('link: an expired link URL shows the message, and the page makes no confirm call', async () => {
    const path = await linkPath(await adapterId('slack-expired'), 'U-expired', 'expired.slack');
    await instance.pg.query("update link_challenges set expires_at = now() - interval '1 minute' where platform_user_id = $1", [
      'U-expired',
    ]);
    const { page, problems } = await signedIn(instance.bob);
    const confirms: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/link-challenges/')) confirms.push(request.url());
    });
    await page.goto(path);
    await page.getByText('This link does not exist, was used, or expired.', { exact: false }).waitFor();
    expect(await page.getByRole('button', { name: 'This account is mine. Link it' }).count()).toBe(0);
    expect(await page.getByText('expired.slack').count()).toBe(0);
    expect(confirms).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: Bob removes a link of a chat account after the confirmation that names it', async () => {
    // `DELETE /v1/me/links/<id>` takes only an ID in the format of identity.
    const id = `lnk_${ulid()}`;
    await instance.pg.query(
      `insert into linked_identities (id, account_id, provider, tenant, external_id, display_name, verified_via, verified_at)
       values ($1, $2, 'slack', 'slack-remove', 'U-remove', 'bob.remove', 'email-policy', now())`,
      [id, instance.bob.id],
    );
    const { page, problems, dialogs } = await signedIn(instance.bob);
    await page.goto('/connections');
    const links = page.getByRole('region', { name: 'Chat accounts' });
    const row = links.locator(`[data-link-id="${id}"]`);
    await row.waitFor();
    expect(await row.textContent()).toContain('U-remove');
    expect(await row.locator('[data-verified-via]').textContent()).toBe('Verified email');

    // The first confirmation keeps the link.
    await row.getByRole('button', { name: 'Remove the link of bob.remove' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove the link of bob.remove?' });
    await dialog.getByText('The chat account bob.remove (slack, U-remove) can no longer act as you.', { exact: false }).waitFor();
    // The removal blocks the automatic link by email. The dialog states that.
    await dialog.getByText('Zelkova does not link this account by email again', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Keep the link' }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect(await row.count()).toBe(1);

    await row.getByRole('button', { name: 'Remove the link of bob.remove' }).click();
    await dialog.getByRole('button', { name: 'Remove the link' }).click();
    await links.getByText('You removed the link of bob.remove.').waitFor();
    await expect.poll(() => row.count()).toBe(0);
    const { rows } = await instance.pg.query('select id from linked_identities where id = $1', [id]);
    expect(rows).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
  it('connections: Bob connects Slack for chat, and the sign-in returns to Connections, which shows the new link', async () => {
    instance.oidc.user = { sub: 'U-connect', team: 'T-connect', name: 'bob.connect' };
    const { page, problems, dialogs } = await signedIn(instance.bob);
    await page.goto('/connections');
    const links = page.getByRole('region', { name: 'Chat accounts' });
    await links.getByRole('button', { name: 'Connect Slack for chat' }).click();
    // The fake sign-in sends the browser back to /account/link-callback, and the page opens Connections.
    const row = links.locator('tr', { hasText: 'U-connect' });
    await row.waitFor();
    expect(new URL(page.url()).pathname).toBe('/connections');
    expect(await row.locator('[data-verified-via]').textContent()).toBe('Sign-in with the provider');
    expect(await row.textContent()).toContain('bob.connect');
    const { rows } = await instance.pg.query(
      `select account_id, tenant, verified_via from linked_identities where provider = 'slack' and external_id = 'U-connect'`,
    );
    expect(rows).toEqual([{ account_id: instance.bob.id, tenant: 'T-connect', verified_via: 'oauth' }]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: Bob connects Discord and a generic OpenID Connect account, each with its own button', async () => {
    const { page, problems, dialogs } = await signedIn(instance.bob);
    await page.goto('/connections');
    const links = page.getByRole('region', { name: 'Chat accounts' });
    for (const [button, sub] of [
      ['Connect Discord for chat', 'D-connect'],
      ['Connect OpenID Connect for chat', 'O-connect'],
    ] as const) {
      instance.oidc.user = { sub, team: 'T-unused', name: `bob.${sub}` };
      await links.getByRole('button', { name: button }).click();
      await links.locator('tr', { hasText: sub }).waitFor();
      expect(new URL(page.url()).pathname).toBe('/connections');
    }
    const { rows } = await instance.pg.query(
      `select provider, tenant, display_name from linked_identities where external_id in ('D-connect', 'O-connect') order by provider`,
    );
    expect(rows).toEqual([
      { provider: 'discord', tenant: '', display_name: 'bob.D-connect' },
      { provider: 'oidc', tenant: instance.oidc.issuer, display_name: 'bob.O-connect' },
    ]);
    expect(dialogs).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: the Chat accounts section shows no connect button when identity.linkProviders is empty', async () => {
    const { page, problems } = await signedIn(instance.bob);
    await page.route('**/v1/me', async (route) => {
      const response = await route.fetch();
      const me = (await response.json()) as { console: { linkProviders: string[] } };
      await route.fulfill({ response, json: { ...me, console: { ...me.console, linkProviders: [] } } });
    });
    await page.goto('/connections');
    const links = page.getByRole('region', { name: 'Chat accounts' });
    await links.getByText('These chat accounts act as you', { exact: false }).waitFor();
    expect(await links.getByRole('button', { name: /^Connect / }).count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('link callback: a wrong state and a cancelled sign-in show a message, and make no link', async () => {
    const { page, problems } = await signedIn(instance.bob);
    await page.goto('/account/link-callback?state=wrong&code=wrong');
    await page.getByText('This sign-in does not exist, was used, or expired.', { exact: false }).waitFor();
    await page.goto('/account/link-callback?error=access_denied&state=wrong');
    await page.getByText('The sign-in to the chat service did not finish, so Zelkova made no link.').waitFor();
    await page.getByRole('link', { name: 'Back to Connections' }).click();
    await page.getByRole('heading', { name: 'Connections', level: 1 }).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: an owner creates a schedule for 0 2 * * * in Asia/Seoul as a service account, and the list shows the next due time', async () => {
    const id = await serviceAccount('nightly-sales', 'Nightly sales', ['reporter']);
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Schedules').click();
    await page.getByRole('heading', { name: 'Schedules', level: 1 }).waitFor();
    // The Schedules page has no create form.
    await page.getByRole('heading', { name: 'All schedules' }).waitFor();
    expect(await page.getByLabel('Name', { exact: true }).count()).toBe(0);
    await page.getByRole('link', { name: 'New schedule' }).click();
    await page.getByRole('heading', { name: 'Create a schedule', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/admin/schedules/new');
    expect(await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Schedules', exact: true }).getAttribute('aria-current')).toBe('page');
    await page.getByLabel('Name', { exact: true }).fill('nightly-sales-kr');
    await page.getByLabel('Workflow', { exact: true }).fill('monthly-sales-report');
    // The form of the input comes from the input schema of the workflow.
    await page.getByLabel(/^month/).fill('2026-10');
    await page.getByLabel('Cron expression').fill('0 2 * * *');
    await page.getByLabel('Time zone').fill('Asia/Seoul');
    // The service accounts come first in the list of accounts.
    const groups = await page.locator('#schedule-run-as optgroup').evaluateAll((items) => items.map((item) => (item as unknown as { label: string }).label));
    expect(groups).toEqual(['Service accounts', 'People']);
    await page.getByLabel('Run as').selectOption(id);
    await page.getByRole('button', { name: 'Create', exact: true }).click();

    const row = page.locator('tr', { hasText: 'nightly-sales-kr' });
    await row.locator('[data-schedule-status="enabled"]').waitFor();
    expect(await row.textContent()).toContain('0 2 * * * in Asia/Seoul');
    expect(await row.textContent()).toContain('Nightly sales');
    const due = await row.locator('[data-next-due]').getAttribute('data-next-due');
    expect(due).not.toBe('');
    const seoul = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' }).format(new Date(due ?? ''));
    expect(seoul).toBe('02:00');
    expect(new Date(due ?? '').getTime()).toBeGreaterThan(Date.now());
    expect(await row.locator('[data-next-due]').textContent()).toContain('(Asia/Seoul)');
    // The save opened the Schedules page.
    expect(new URL(page.url()).pathname).toBe('/admin/schedules');
    expect(await page.getByLabel('Name', { exact: true }).count()).toBe(0);
    expect(await page.getByRole('link', { name: 'New schedule' }).count()).toBe(1);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: a save for an account without the permission of the workflow shows permission_denied with the account', async () => {
    const id = await serviceAccount('plain-job', 'Plain job', []);
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules/new');
    await page.getByLabel('Name', { exact: true }).fill('plain-report');
    await page.getByLabel('Workflow', { exact: true }).fill('monthly-sales-report');
    await page.getByLabel(/^month/).fill('2026-10');
    await page.getByLabel('Cron expression').fill('0 3 * * *');
    await page.getByLabel('Run as').selectOption(id);
    const save = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/admin/schedules' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    expect((await save).status()).toBe(403);
    await page
      .locator('[data-schedule-error="permission_denied"]')
      .getByText('The account Plain job may not start the workflow monthly-sales-report. It does not have: reports:run.')
      .waitFor();
    // The page stays open with the values, and no schedule exists.
    expect(new URL(page.url()).pathname).toBe('/admin/schedules/new');
    expect(await page.getByLabel('Name', { exact: true }).inputValue()).toBe('plain-report');
    const { rows } = await instance.pg.query('select id from schedules where name = $1', ['plain-report']);
    expect(rows).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: the form of a workflow that the owner may not start comes from its input schema', async () => {
    const id = await serviceAccount('payroll-job', 'Payroll job', ['payroll']);
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules/new');
    // Alice does not hold finance:run, so GET /v1/workflows does not list payroll.
    const startable = await aliceRequest('GET', '/v1/workflows');
    expect(((await startable.json()) as { items: { name: string }[] }).items.map((item) => item.name)).not.toContain('payroll');
    // The datalist of the form holds payroll. The form shows after the workflows and the accounts load.
    await page.locator('#schedule-workflows option[value="payroll"]').waitFor({ state: 'attached' });
    await page.getByLabel('Name', { exact: true }).fill('monthly-payroll');
    await page.getByLabel('Workflow', { exact: true }).fill('payroll');
    await page.getByLabel('Cron expression').fill('0 4 1 * *');
    await page.getByLabel('Run as').selectOption(id);
    // The input is a form from the schema, not JSON text.
    expect(await page.getByLabel('Input (JSON)').count()).toBe(0);
    const save = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/admin/schedules' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const response = await save;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).toMatchObject({ workflow: 'payroll', input: {} });
    await page.locator('tr', { hasText: 'monthly-payroll' }).locator('[data-schedule-status="enabled"]').waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: the workflow name links to the workflow page, and a workflow that the owner may not start has no link', async () => {
    await scheduleId('linked-report', await serviceAccount('link-job', 'Link job', ['reporter']));
    const payroll = await aliceRequest('POST', '/v1/admin/schedules', {
      name: 'unlinked-payroll',
      workflow: 'payroll',
      input: {},
      when: { cron: '0 4 1 * *' },
      runAs: await serviceAccount('unlinked-job', 'Unlinked job', ['payroll']),
    });
    expect(payroll.status).toBe(201);
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules');
    const link = page.locator('tr', { hasText: 'linked-report' }).getByRole('link', { name: 'monthly-sales-report', exact: true });
    await link.waitFor();
    // The other link shows, so the page has the workflows of Alice. That list does not hold payroll.
    const row = page.locator('tr', { hasText: 'unlinked-payroll' });
    await row.getByRole('cell', { name: 'payroll', exact: true }).waitFor();
    expect(await row.getByRole('link').count()).toBe(0);

    await link.click();
    await page.getByRole('heading', { name: 'monthly-sales-report', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/workflows/monthly-sales-report');
    await page.goBack();
    await page.getByRole('heading', { name: 'Schedules', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/admin/schedules');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: the list shows the workflow names without links when GET /v1/workflows fails', async () => {
    await scheduleId('no-workflows-report', await serviceAccount('no-workflows-job', 'No workflows job', ['reporter']));
    const { page, problems } = await signedIn(instance.alice);
    let reads = 0;
    await page.route('**/v1/workflows', (route) => {
      reads += 1;
      return route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'The server failed.' } } });
    });
    await page.goto('/admin/schedules');
    // The console tries a failed read again once. After the second answer, the read has failed.
    await expect.poll(() => reads, PAGE_WAIT).toBe(2);
    await page.waitForLoadState('networkidle');
    const row = page.locator('tr', { hasText: 'no-workflows-report' });
    await row.getByRole('cell', { name: 'monthly-sales-report', exact: true }).waitFor();
    expect(await row.getByRole('link').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: Cancel and the Back button of the browser leave the new schedule page, and no schedule exists', async () => {
    const { page, problems } = await signedIn(instance.alice);
    // An empty list also shows the link to the new page.
    await page.route((url) => url.pathname === '/v1/admin/schedules', (route) => route.fulfill({ json: { items: [] } }));
    await page.goto('/admin/schedules');
    await page.getByText('No schedule exists.').waitFor();
    for (const leave of [() => page.getByRole('button', { name: 'Cancel', exact: true }).click(), () => page.goBack()]) {
      await page.getByRole('link', { name: 'New schedule' }).click();
      await page.getByLabel('Name', { exact: true }).fill('left-report');
      await leave();
      await page.getByRole('heading', { name: 'Schedules', level: 1 }).waitFor();
      expect(new URL(page.url()).pathname).toBe('/admin/schedules');
    }
    const { rows } = await instance.pg.query('select id from schedules where name = $1', ['left-report']);
    expect(rows).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: the end of a save does not move a person who left the new schedule page', async () => {
    const id = await serviceAccount('slow-job', 'Slow job', ['reporter']);
    const { page, problems } = await signedIn(instance.alice);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route((url) => url.pathname === '/v1/admin/schedules', async (route) => {
      if (route.request().method() === 'POST') await held;
      await route.continue();
    });
    await page.goto('/admin/schedules/new');
    await page.getByLabel('Name', { exact: true }).fill('slow-report');
    await page.getByLabel('Workflow', { exact: true }).fill('monthly-sales-report');
    await page.getByLabel(/^month/).fill('2026-10');
    await page.getByLabel('Cron expression').fill('0 5 * * *');
    await page.getByLabel('Run as').selectOption(id);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    // Cancel cannot stop a save that the server already has.
    await expect.poll(() => page.getByRole('button', { name: 'Cancel', exact: true }).isDisabled()).toBe(true);
    await navLinks(page).getByText('Runs', { exact: true }).click();
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    const saved = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/v1/admin/schedules');
    release();
    expect((await saved).status()).toBe(201);
    // A wrong navigation follows the response at once.
    await page.waitForTimeout(500);
    expect(new URL(page.url()).pathname).toBe('/runs');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: "Fire now" starts a run, and the firings list shows it with the run link', async () => {
    await scheduleId('fire-now-report', await serviceAccount('fire-job', 'Fire job', ['reporter']));
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules');
    await rowAction(page, 'fire-now-report', 'Fire now');
    const status = page.locator('[data-fire-outcome="started"]');
    await status.waitFor();
    const runId = (await status.getByRole('link').textContent()) ?? '';
    expect(runId).toMatch(/^run_/);
    expect(instance.queued(runId).workflow).toBe('monthly-sales-report');

    const firings = page.getByRole('region', { name: 'Firings of fire-now-report' });
    const firing = firings.locator('[data-firing-outcome="started"]');
    await firing.waitFor();
    expect(await firing.getByRole('link').textContent()).toBe(runId);
    await firing.getByRole('link').click();
    await page.waitForURL((url) => url.pathname === `/runs/${runId}`);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('runs, issue 708: an owner lists all runs and the runs of one account, each with its account and trigger', async () => {
    const jobId = await serviceAccount('runs-job', 'Runs job', ['reporter']);
    const fire = await aliceRequest('POST', `/v1/admin/schedules/${await scheduleId('runs-page-report', jobId)}/fire`, {});
    expect(fire.status).toBe(200);
    const scheduled = ((await fire.json()) as { runId: string }).runId;
    const bobRun = await fetch(`${instance.url}/v1/workflows/monthly-sales-report/runs`, {
      method: 'POST',
      headers: { cookie: await instance.sessionCookie(instance.bob), origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { month: '2026-10' } }),
    });
    expect(bobRun.status).toBe(202);
    const bobRunId = ((await bobRun.json()) as { id: string }).id;

    const { page, problems } = await signedIn(instance.alice);
    const queries: URLSearchParams[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/v1/runs') queries.push(url.searchParams);
    });
    await page.goto('/runs');
    const scope = page.getByLabel('Show');
    await scope.waitFor();
    // My runs is the default. It reads only the own runs, and it shows no run of a different account.
    expect(await scope.inputValue()).toBe('mine');
    await expect.poll(() => queries.length, PAGE_WAIT).toBeGreaterThan(0);
    expect(queries.filter((query) => query.has('all') || query.has('account'))).toEqual([]);
    expect(await page.getByRole('link', { name: bobRunId }).count()).toBe(0);

    await scope.selectOption('all');
    const bobRow = page.getByRole('row').filter({ has: page.getByRole('link', { name: bobRunId }) });
    await bobRow.waitFor();
    expect(await page.getByRole('columnheader').allTextContents()).toEqual(['Run', 'Workflow', 'Account', 'Trigger', 'Status', 'Created']);
    // The name comes from GET /v1/admin/accounts, which can answer after the runs.
    await expect.poll(() => bobRow.getByRole('cell').nth(2).textContent(), PAGE_WAIT).toBe('Bob');
    expect(await bobRow.getByRole('cell').nth(3).textContent()).toBe('api');
    const jobRow = page.getByRole('row').filter({ has: page.getByRole('link', { name: scheduled }) });
    expect(await jobRow.getByRole('cell').nth(2).textContent()).toBe('Runs job');
    expect(await jobRow.getByRole('cell').nth(3).textContent()).toBe('schedule');

    // The choice lists the service accounts too.
    await scope.selectOption({ label: 'Runs job (runs-job)' });
    await expect.poll(() => page.getByRole('link', { name: bobRunId }).count(), PAGE_WAIT).toBe(0);
    await page.getByRole('link', { name: scheduled }).waitFor();
    expect(await page.getByRole('row').filter({ hasText: 'Bob' }).count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('runs, issue 708: "Show more" of All runs reads the next page with all=true and the cursor', async () => {
    for (let i = 0; i < 2; i += 1) {
      expect((await aliceRequest('POST', '/v1/workflows/monthly-sales-report/runs', { input: { month: '2026-10' } })).status).toBe(202);
    }
    const { page, problems } = await signedIn(instance.alice);
    const requests: URL[] = [];
    // One run on each page, so the two runs above give a second page.
    await page.route((url) => url.pathname === '/v1/runs', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('all') !== 'true') return route.continue();
      requests.push(url);
      url.searchParams.set('limit', '1');
      await route.continue({ url: url.toString() });
    });
    await page.goto('/runs');
    await page.getByLabel('Show').selectOption('all');
    const links = page.getByRole('main').getByRole('link', { name: /^run_/ });
    await expect.poll(() => links.count(), PAGE_WAIT).toBe(1);
    const first = await links.first().textContent();
    await page.getByRole('button', { name: 'Show more' }).click();
    await expect.poll(() => links.count(), PAGE_WAIT).toBe(2);
    expect(await links.first().textContent()).toBe(first);
    const next = requests.find((url) => url.searchParams.has('cursor'));
    expect(next?.searchParams.get('all')).toBe('true');
    expect(next?.searchParams.has('account')).toBe(false);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('runs, issue 708: a member without zelkova:runs-all sees no choice and only the own runs', async () => {
    const { page, problems } = await newTab();
    const queries: URLSearchParams[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/v1/runs') queries.push(url.searchParams);
    });
    await page.goto('/sign-in');
    await signIn(page, instance.bob);
    await landingHeading(page).waitFor();
    await page.goto('/runs');
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    await expect.poll(() => queries.length, PAGE_WAIT).toBeGreaterThan(0);
    expect(await page.getByLabel('Show').count()).toBe(0);
    expect(await page.getByRole('columnheader', { name: 'Account' }).count()).toBe(0);
    expect(queries.filter((query) => query.has('all') || query.has('account'))).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: an owner pauses and resumes a schedule, and deletes it after the confirmation that names it', async () => {
    await scheduleId('pause-report', await serviceAccount('pause-job', 'Pause job', ['reporter']));
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules');
    const row = page.locator('tr', { hasText: 'pause-report' });
    await rowAction(page, 'pause-report', 'Pause');
    await row.locator('[data-schedule-status="paused"]').waitFor();
    expect(await row.locator('[data-next-due]').getAttribute('data-next-due')).toBe('');
    await rowAction(page, 'pause-report', 'Resume');
    await row.locator('[data-schedule-status="enabled"]').waitFor();

    // Cancel changes nothing.
    await rowAction(page, 'pause-report', 'Delete');
    const confirm = page.getByRole('dialog', { name: 'Delete pause-report?' });
    await confirm.waitFor();
    expect(await confirm.textContent()).toContain('This deletes the schedule pause-report and its firings.');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    expect(await row.count()).toBe(1);

    await rowAction(page, 'pause-report', 'Delete');
    await confirm.getByRole('button', { name: 'Delete pause-report' }).click();
    await expect.poll(() => row.count(), PAGE_WAIT).toBe(0);
    const { rows } = await instance.pg.query('select id from schedules where name = $1', ['pause-report']);
    expect(rows).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: the row menu works with the keyboard, puts Delete last, and Escape gives the focus back to the menu button', async () => {
    await scheduleId('keys-report', await serviceAccount('keys-job', 'Keys job', ['reporter']));
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules');
    const row = page.locator('tr', { hasText: 'keys-report' });
    const button = row.getByRole('button', { name: 'Actions for keys-report', exact: true });
    const menu = page.getByRole('menu');
    const focused = () => page.evaluate("document.activeElement?.textContent ?? ''");
    const onButton = async () => (await page.evaluate("document.activeElement?.getAttribute('aria-label')")) === 'Actions for keys-report';

    // Enter opens the menu on its first item, and the arrow keys move between the items.
    await button.focus();
    await page.keyboard.press('Enter');
    await menu.waitFor();
    expect(await menu.getByRole('menuitem').allTextContents()).toEqual(['Edit', 'Pause', 'Fire now', 'Firings', 'Delete']);
    expect(await menu.getByRole('separator').count()).toBe(1);
    await expect.poll(focused).toBe('Edit');
    await page.keyboard.press('ArrowDown');
    await expect.poll(focused).toBe('Pause');
    await page.keyboard.press('ArrowUp');
    await expect.poll(focused).toBe('Edit');

    // Escape closes the menu and gives the focus back to the menu button.
    await page.keyboard.press('Escape');
    await expect.poll(() => menu.count()).toBe(0);
    await expect.poll(onButton).toBe(true);

    // Space opens the menu too, and Enter selects an item.
    await page.keyboard.press(' ');
    await menu.waitFor();
    await page.keyboard.press('ArrowDown');
    await expect.poll(focused).toBe('Pause');
    await page.keyboard.press('Enter');
    await row.locator('[data-schedule-status="paused"]').waitFor();
    await expect.poll(onButton).toBe(true);

    // The dialog of an item gives the focus back to the menu button when it closes.
    await page.keyboard.press('Enter');
    await menu.waitFor();
    await page.keyboard.press('End');
    await expect.poll(focused).toBe('Delete');
    await page.keyboard.press('Enter');
    await page.getByRole('dialog', { name: 'Delete keys-report?' }).waitFor();
    await page.keyboard.press('Escape');
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    await expect.poll(onButton).toBe(true);
    expect(await row.count()).toBe(1);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: a 409 of a change shows the message, and the reload reads the schedule again', async () => {
    const id = await scheduleId('conflict-report', await serviceAccount('conflict-job', 'Conflict job', ['reporter']));
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules');
    const heading = page.getByRole('heading', { name: 'Change conflict-report' });
    // Cancel closes the form.
    await rowAction(page, 'conflict-report', 'Edit');
    await heading.waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.poll(() => heading.count()).toBe(0);
    await rowAction(page, 'conflict-report', 'Edit');
    await heading.waitFor();
    expect(await page.getByLabel(/^month/).inputValue()).toBe('2026-10');

    // A firing without a run blocks a change of the input.
    await instance.pg.query(
      `insert into schedule_firings (schedule_id, due_at, outcome, purge_after) values ($1, now(), 'started', now() + interval '1 day')`,
      [id],
    );
    await page.getByLabel(/^month/).fill('2026-11');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const notice = page.locator('[data-schedule-error="conflict"]');
    await notice.getByText('A firing of the schedule has no run yet.', { exact: false }).waitFor();

    // A different change came first. The reload shows it, and the next save sends only the input.
    await instance.pg.query('delete from schedule_firings where schedule_id = $1', [id]);
    await instance.pg.query(`update schedules set overlap = 'parallel' where id = $1`, [id]);
    await page.getByRole('button', { name: 'Reload the schedule' }).click();
    await expect.poll(() => page.getByLabel('If the previous run is not finished').inputValue(), PAGE_WAIT).toBe('parallel');
    expect(await page.getByLabel(/^month/).inputValue()).toBe('2026-10');
    expect(await notice.count()).toBe(0);
    await page.getByLabel(/^month/).fill('2026-11');
    const save = page.waitForRequest((request) => request.method() === 'PATCH');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await save).postDataJSON()).toEqual({ input: { month: '2026-11' } });
    await expect.poll(() => heading.count(), PAGE_WAIT).toBe(0);
    expect(await page.getByLabel('Name', { exact: true }).count()).toBe(0);
    const response = await aliceRequest('GET', `/v1/admin/schedules/${id}`);
    expect(((await response.json()) as { input: unknown; overlap: string })).toMatchObject({ input: { month: '2026-11' }, overlap: 'parallel' });
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: a schedule that a suspension paused shows the reason', async () => {
    const account = await serviceAccount('suspended-job', 'Suspended job', ['reporter']);
    await scheduleId('suspended-report', account);
    const suspend = await aliceRequest('POST', `/v1/admin/accounts/${account}/suspend`, { reason: 'Rotated' });
    expect(suspend.status).toBe(204);
    await expect
      .poll(async () => (await instance.pg.query<{ paused_reason: string | null }>('select paused_reason from schedules where name = $1', ['suspended-report'])).rows[0]?.paused_reason)
      .toBe('account-suspended');
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/admin/schedules');
    const row = page.locator('tr', { hasText: 'suspended-report' });
    await row.locator('[data-schedule-status="paused"]').waitFor();
    expect(await row.locator('[data-paused-reason="account-suspended"]').textContent()).toContain('Paused because the account is suspended.');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('schedules: a member who opens /admin/schedules or /admin/schedules/new sees one message with zelkova:schedules', async () => {
    const { page, problems } = await signedIn(instance.bob);
    expect(await navLinks(page).allTextContents()).not.toContain('Schedules');
    for (const path of ['/admin/schedules', '/admin/schedules/new']) {
      await page.goto(path);
      await page.getByText('This needs a permission that you do not have: zelkova:schedules.').waitFor();
      expect(await page.getByRole('alert').count()).toBe(1);
      expect(await page.getByRole('table').count()).toBe(0);
      expect(await page.getByLabel('Name', { exact: true }).count()).toBe(0);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('administrators: an owner makes a member an admin and then a member again, each after a confirmation that names the person', async () => {
    const vera = await invitePerson('vera@example.com', 'Vera');
    await instance.activate(vera);
    const veraCookie = await instance.sessionCookie(vera);
    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Administrators', { exact: true }).click();
    await page.getByRole('heading', { name: 'Administrators', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/owner/admins');
    // The page names the rule of the last owner and the end of the sessions.
    expect(await page.locator('[data-admins-rule="last-owner"]').textContent()).toContain('at least one active owner');
    expect(await page.locator('[data-admins-rule="sessions"]').textContent()).toContain('ends each session');

    const row = page.locator(`[data-account-id="${vera.id}"]`);
    await row.locator('[data-system-role="member"]').waitFor();
    await row.getByLabel('New system role for Vera').selectOption('admin');
    await row.getByRole('button', { name: 'Change the system role of Vera' }).click();
    const dialog = page.getByRole('dialog', { name: 'Change the system role of Vera?' });
    expect(await dialog.textContent()).toContain('The system role of Vera (vera@example.com) changes from member to admin.');
    expect(await dialog.textContent()).toContain('Each session of Vera ends now');
    await dialog.getByRole('button', { name: 'Make Vera admin' }).click();
    await row.locator('[data-system-role="admin"]').waitFor();
    await page.getByRole('status').getByText('The system role of Vera is now admin.').waitFor();
    // The promotion ended the session of Vera.
    expect((await fetch(`${instance.url}/v1/me`, { headers: { cookie: veraCookie } })).status).toBe(401);

    await row.getByLabel('New system role for Vera').selectOption('member');
    await row.getByRole('button', { name: 'Change the system role of Vera' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Make Vera member' }).click();
    await row.locator('[data-system-role="member"]').waitFor();
    const { rows } = await instance.pg.query<{ meta: { before: string; after: string } }>(
      "select meta from logs where kind = 'admin' and meta->>'action' = 'account.set-system-role' and meta->>'target' = $1 order by id",
      [vera.id],
    );
    expect(rows.map((entry) => [entry.meta.before, entry.meta.after])).toEqual([
      ['member', 'admin'],
      ['admin', 'member'],
    ]);

    // Alice is the last active owner, so the API refuses her demotion, and the page shows the message.
    const alice = page.locator(`[data-account-id="${instance.alice.id}"]`);
    await alice.getByLabel('New system role for Alice').selectOption('member');
    await alice.getByRole('button', { name: 'Change the system role of Alice' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Make Alice member' }).click();
    await page.getByText('The account is the last active owner.', { exact: false }).waitFor();
    expect(await alice.locator('[data-system-role="owner"]').count()).toBe(1);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('administrators: the Second factor column shows the passkeys and the authenticator app of each person, or None', async () => {
    const faye = await invitePerson('faye@example.com', 'Faye');
    await instance.activate(faye);
    const gus = await invitePerson('gus@example.com', 'Gus');
    await instance.activate(gus);
    for (const id of ['pk-faye-1', 'pk-faye-2']) {
      await instance.pg.query(
        `insert into auth_passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up) values ($1, 'key', $2, $1, 0, 'singleDevice', false)`,
        [id, faye.id],
      );
    }
    for (const person of [faye, gus]) await instance.pg.query('update auth_users set two_factor_enabled = true where id = $1', [person.id]);

    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/owner/admins');
    await page.getByRole('columnheader', { name: 'Second factor' }).waitFor();
    const factors = (person: Person) => page.locator(`[data-account-id="${person.id}"] [data-factors]`);
    await factors(faye).getByText('Passkey (2), Authenticator app').waitFor();
    expect(await factors(gus).textContent()).toBe('Authenticator app');
    // The rule `identity.requireMfaForAdmins` is off on this instance, so the page marks no person.
    expect(await factors(instance.bob).textContent()).toBe('None');
    expect(await factors(instance.bob).getAttribute('data-factors')).toBe('none');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('administrators: an admin who is not an owner does not see the page, and the API refuses the change', async () => {
    const wade = await invitePerson('wade@example.com', 'Wade', 'admin');
    await instance.activate(wade);
    const { page, problems } = await signedIn(wade);
    const links = await navLinks(page).allTextContents();
    expect(links).toContain('People');
    expect(links).not.toContain('Administrators');
    await page.goto('/owner/admins');
    await page.getByText('This needs a permission that you do not have: zelkova:admins.').waitFor();
    expect(await page.getByRole('table').count()).toBe(0);

    const response = await fetch(`${instance.url}/v1/admin/accounts/${instance.bob.id}/system-role`, {
      method: 'PUT',
      headers: { cookie: await instance.sessionCookie(wade), origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: { details: { missing: string[] } } }).error.details.missing).toEqual(['zelkova:admins']);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});

/** Adds a CDP virtual authenticator of Chromium to the page (decision 0005). The page then does each passkey ceremony. */
async function virtualAuthenticator(page: Page): Promise<() => Promise<{ rpId?: string }[]>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials;
}

/** Invites a person through the API as Alice. */
async function invitePerson(email: string, displayName: string, systemRole: 'member' | 'admin' = 'member'): Promise<Person> {
  const response = await aliceRequest('POST', '/v1/admin/accounts', { email, displayName, systemRole });
  expect(response.status).toBe(201);
  const { account, inviteUrl } = (await response.json()) as { account: { id: Person['id'] }; inviteUrl: string };
  return { id: account.id, email, displayName, inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1) };
}

async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL((url) => url.pathname === '/sign-in');
}

describe('console in the browser: passkeys and two-factor', () => {
  it('an administrator accepts her invitation with a passkey, and then signs in with it, with no password and no TOTP', async () => {
    const pia = await invitePerson('pia@example.com', 'Pia', 'admin');
    const { page, problems } = await newTab();
    const credentials = await virtualAuthenticator(page);
    await page.goto(`/invite/${pia.inviteToken}`);
    await expect.poll(() => page.getByText('pia@example.com', { exact: false }).count(), PAGE_WAIT).toBe(1);
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await landingHeading(page).waitFor();
    // The RP ID is the host of server.publicUrl, and the account has no password.
    expect((await credentials()).map((c) => c.rpId)).toEqual(['localhost']);
    expect((await instance.pg.query('select id from auth_credentials where user_id = $1', [pia.id])).rows).toEqual([]);
    expect((await instance.pg.query('select id from auth_passkeys where user_id = $1', [pia.id])).rows).toHaveLength(1);

    await signOut(page);
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await landingHeading(page).waitFor();
    await page.goto('/account');
    await page.getByRole('region', { name: 'Profile' }).getByText('pia@example.com', { exact: true }).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('my account: a person adds a passkey after a new sign-in when the session is old, and removes it after the confirmation', async () => {
    const quinn = await invitePerson('quinn@example.com', 'Quinn');
    await instance.activate(quinn);
    const { page, problems } = await signedIn(quinn);
    await virtualAuthenticator(page);
    // The session started 11 minutes ago, so it cannot add a passkey.
    await instance.pg.query("update auth_sessions set created_at = now() - interval '11 minutes' where user_id = $1", [quinn.id]);
    await page.goto('/account');
    const passkeys = page.getByRole('region', { name: 'Passkeys' });
    await passkeys.getByText('You have no passkey.').waitFor();
    await passkeys.getByRole('button', { name: 'Add a passkey' }).click();
    await passkeys.getByText('To add a passkey, sign in again.', { exact: false }).waitFor();
    await passkeys.getByRole('button', { name: 'Sign in again' }).click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signIn(page, quinn);
    await page.waitForURL((url) => url.pathname === '/account');

    await passkeys.getByRole('button', { name: 'Add a passkey' }).click();
    await passkeys.getByText('You added a passkey.').waitFor();
    const row = passkeys.locator('[data-passkey-id]');
    // The list loads again after the message shows, so the test waits for the row.
    await row.waitFor();
    expect(await row.count()).toBe(1);
    expect((await instance.pg.query('select id from auth_passkeys where user_id = $1', [quinn.id])).rows).toHaveLength(1);

    await row.getByRole('button', { name: 'Remove the passkey Passkey' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove the passkey' }).click();
    await passkeys.getByText('You removed a passkey.').waitFor();
    await row.waitFor({ state: 'detached' });
    expect(await row.count()).toBe(0);
    expect((await instance.pg.query('select id from auth_passkeys where user_id = $1', [quinn.id])).rows).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('my account: a person turns on TOTP with an SVG QR code, then signs in with a code and with a backup code', async () => {
    const tess = await invitePerson('tess@example.com', 'Tess');
    await instance.activate(tess);
    const tab = await newTab();
    const { page, problems } = tab;
    await page.addInitScript(
      "window.violations = []; document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective + ' ' + event.blockedURI));",
    );
    await page.goto('/sign-in');
    await signIn(page, tess);
    await landingHeading(page).waitFor();
    await page.goto('/account');
    const twoFactor = page.getByRole('region', { name: 'Two-factor sign-in' });
    await twoFactor.locator('[data-two-factor="off"]').waitFor();
    await twoFactor.getByLabel('Password').fill(PASSWORD);
    await twoFactor.getByRole('button', { name: 'Turn on' }).click();

    // The QR code is an SVG element, not a data: image. The header shows the mark as an image, so the check looks only in the section.
    await twoFactor.locator('svg[data-qr-code]').waitFor();
    expect(await twoFactor.locator('img').count()).toBe(0);
    const key = (await twoFactor.locator('[data-totp-key]').textContent()) ?? '';
    const uri = `otpauth://totp/Zelkova:tess?secret=${key}`;
    const backupCodes = await twoFactor.getByRole('list', { name: 'Backup codes' }).getByRole('listitem').allTextContents();
    expect(backupCodes).toHaveLength(10);
    await twoFactor.getByLabel('Code from the app').fill(totpCode(uri));
    await twoFactor.getByRole('button', { name: 'Confirm' }).click();
    await twoFactor.getByText('Two-factor sign-in is now on.').waitFor();
    await twoFactor.locator('[data-two-factor="on"]').waitFor();
    expect(await page.evaluate('window.violations')).toEqual([]);

    // A password sign-in now asks for the code.
    await signOut(page);
    await signIn(page, tess);
    await page.getByLabel('Code', { exact: true }).fill(totpCode(uri));
    await page.getByRole('button', { name: 'Continue' }).click();
    await landingHeading(page).waitFor();

    await signOut(page);
    await signIn(page, tess);
    await page.getByRole('button', { name: 'Use a backup code' }).click();
    await page.getByLabel('Backup code').fill(backupCodes[0] ?? '');
    await page.getByRole('button', { name: 'Continue' }).click();
    await landingHeading(page).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});

describe('console in the browser: the factor rule for administrators', () => {
  let ruled: Instance;
  let owner: Caller;

  beforeAll(async () => {
    ruled = await startInstance(consoleRoot, { requireMfaForAdmins: true });
    owner = { accountId: ruled.alice.id, accountKind: 'person', via: { kind: 'session' } };
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    await ruled?.close();
  }, BROWSER_TIMEOUT_MS);

  /** A new browser context on the instance with the rule, and one page with a CSP violation list. */
  async function ruledTab(): Promise<Tab> {
    const context = await browser.newContext({ baseURL: ruled.url });
    contexts.push(context);
    const page = await context.newPage();
    const tab: Tab = { page, problems: [], dialogs: [] };
    page.on('console', (message) => {
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) tab.problems.push(message.text());
    });
    page.on('pageerror', (error) => tab.problems.push(error.message));
    await page.addInitScript(
      "window.violations = []; document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective + ' ' + event.blockedURI));",
    );
    return tab;
  }

  /** Invites a member as the owner, and accepts the invitation through the API. */
  async function activeMember(email: string, displayName: string): Promise<Person> {
    const { account, inviteUrl } = await ruled.identity.admin.invite(owner, { email, displayName });
    const person = { id: account.id, email, displayName, inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1) };
    await ruled.activate(person);
    return person;
  }

  it('an owner makes a member an administrator on the Administrators page, and the next sign-in asks for a factor, and the pages change', async () => {
    const mona = await activeMember('mona@example.com', 'Mona');
    const { page, problems } = await ruledTab();
    await virtualAuthenticator(page);
    await page.goto('/sign-in');
    await signIn(page, mona);
    await landingHeading(page).waitFor();
    await page.goto('/home');
    await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    expect(await navLinks(page).getByText('People').count()).toBe(0);

    // The owner Alice has no factor yet, so she enrolls a passkey at her sign-in. Then she changes the role on the page.
    const ownerTab = await ruledTab();
    await virtualAuthenticator(ownerTab.page);
    await ownerTab.page.goto('/sign-in');
    await signIn(ownerTab.page, ruled.alice);
    await ownerTab.page.waitForURL((url) => url.pathname === '/enroll');
    await ownerTab.page.getByRole('button', { name: 'Add a passkey' }).click();
    await landingHeading(ownerTab.page).waitFor();
    await navLinks(ownerTab.page).getByText('Administrators', { exact: true }).click();
    const row = ownerTab.page.locator(`[data-account-id="${mona.id}"]`);
    // Alice has the new passkey. Mona is a member, so the rule does not mark her "None".
    expect(await ownerTab.page.locator(`[data-account-id="${ruled.alice.id}"] [data-factors]`).textContent()).toBe('Passkey (1)');
    await row.locator('[data-factors="none"]').getByText('None', { exact: true }).waitFor();
    await row.getByLabel('New system role for Mona').selectOption('admin');
    await row.getByRole('button', { name: 'Change the system role of Mona' }).click();
    await ownerTab.page.getByRole('dialog').getByRole('button', { name: 'Make Mona admin' }).click();
    await row.locator('[data-system-role="admin"]').waitFor();
    // Now the rule applies to Mona, and she has no factor.
    await row.locator('[data-factors="missing"]').getByText('None: Must enroll at the next sign-in').waitFor();
    // The People page shows the same mark.
    await navLinks(ownerTab.page).getByText('People', { exact: true }).click();
    await ownerTab.page.getByRole('columnheader', { name: 'Application roles' }).waitFor();
    await row.locator('[data-factors="missing"]').getByText('None: Must enroll at the next sign-in').waitFor();
    expect(ownerTab.problems).toEqual([]);
    // The promotion ended the session, so the next page goes to sign-in.
    await navLinks(page).getByText('Runs').click();
    await page.waitForURL((url) => url.pathname === '/sign-in');
    await signIn(page, mona);
    await page.waitForURL((url) => url.pathname === '/enroll');
    expect(new URL(page.url()).searchParams.get('return')).toBe('/runs');
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await page.getByRole('heading', { name: 'Runs', level: 1 }).waitFor();
    expect((await ruled.pg.query('select id from auth_passkeys where user_id = $1', [mona.id])).rows).toHaveLength(1);
    await navLinks(page).getByText('People').waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an administrator with no factor signs in with a password and enrolls TOTP on /enroll with an SVG QR code', async () => {
    const nora = await activeMember('nora@example.com', 'Nora');
    await ruled.identity.admin.setSystemRole(owner, nora.id, 'admin');
    const { page, problems } = await ruledTab();
    await page.goto('/sign-in');
    await signIn(page, nora);
    await page.waitForURL((url) => url.pathname === '/enroll');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Use an authenticator app' }).click();

    // The QR code is an SVG element, not a data: image.
    await page.locator('svg[data-qr-code]').waitFor();
    expect(await page.locator('img').count()).toBe(0);
    const key = (await page.locator('[data-totp-key]').textContent()) ?? '';
    expect(await page.getByRole('list', { name: 'Backup codes' }).getByRole('listitem').count()).toBe(10);
    await page.getByLabel('Code from the app').fill(totpCode(`otpauth://totp/Zelkova:nora?secret=${key}`));
    await page.getByRole('button', { name: 'Confirm' }).click();
    await landingHeading(page).waitFor();
    await navLinks(page).getByText('People').waitFor();
    expect(await page.evaluate('window.violations')).toEqual([]);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an invited administrator who chooses a password goes to /enroll, and a sign-in with a passkey and no TOTP asks for the passkey', async () => {
    const { account, inviteUrl } = await ruled.identity.admin.invite(owner, { email: 'olga@example.com', displayName: 'Olga', systemRole: 'admin' });
    const { page, problems } = await ruledTab();
    await virtualAuthenticator(page);
    await page.goto(new URL(inviteUrl).pathname);
    await page.getByLabel('New password').fill(PASSWORD);
    await page.getByLabel('Type the password again').fill(PASSWORD);
    await page.getByRole('button', { name: 'Accept and sign in' }).click();
    await page.waitForURL((url) => url.pathname === '/enroll');
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await landingHeading(page).waitFor();

    await signOut(page);
    await signIn(page, { id: account.id, email: 'olga@example.com', displayName: 'Olga', inviteToken: '' });
    await page.getByText('Your account signs in with a passkey. Use your passkey.').waitFor();
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await landingHeading(page).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});

// The pages of browser connections in the console. No browser adapter runs. The tests set each status through the
// browser module of the instance.
describe('console in the browser: browser connections', () => {
  let alice: Caller;
  let dana: Person;

  /** A session of the site. No page or response may hold its cookie value. */
  const SESSION = {
    cookies: [{ name: 'sid', value: 'cookie-4d1c', domain: 'portal.example.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
    origins: [],
  };

  /** Saves a session for the connection as Alice, then lets the session check fail. The status becomes `expired`. */
  async function expire(name: string): Promise<void> {
    await instance.browser.connections.upload(alice, name, SESSION);
    const session = await instance.browser.sessions.read(name);
    if (session === null) throw new Error(`The connection ${name} has no session.`);
    await instance.browser.sessions.markExpired(name, session.version);
  }

  /** Alice starts `monthly-sales-report`, and the run opens a re-login wait of the connection. */
  async function aliceReloginRun(connection: string): Promise<{ id: string; waitId: WaitId }> {
    const cookie = await instance.sessionCookie(instance.alice);
    const response = await fetch(`${instance.url}/v1/workflows/monthly-sales-report/runs`, {
      method: 'POST',
      headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { month: '2026-11' } }),
    });
    expect(response.status).toBe(202);
    const { id } = (await response.json()) as { id: string };
    await instance.start(id);
    return { id, waitId: await instance.openRelogin(id, connection) };
  }

  beforeAll(async () => {
    alice = { accountId: instance.alice.id, accountKind: 'person', via: { kind: 'session' } };
    const { account, inviteUrl } = await instance.identity.admin.invite(alice, { email: 'dana@example.com', displayName: 'Dana' });
    dana = { id: account.id, email: 'dana@example.com', displayName: 'Dana', inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1) };
    await instance.activate(dana);
    await instance.browser.connections.setOwner(alice, 'portal', dana.id);
    await expire('portal');
  }, BROWSER_TIMEOUT_MS);

  it('the owner sees the status of her connection, and an expired connection shows a clear expired state', async () => {
    const { page, problems } = await signedIn(dana);
    await navLinks(page).getByText('Connections', { exact: true }).click();
    await page.getByRole('heading', { name: 'Connections', level: 1 }).waitFor();
    const row = page.locator('[data-browser-connection="portal"]');
    await row.locator('[data-browser-status="expired"]').waitFor();
    expect(await row.textContent()).toContain('Expired');
    expect(await row.textContent()).toContain('https://portal.example.test');
    expect(await row.textContent()).toContain('Dana');
    // Dana owns only portal. She sees no other section of the application.
    expect(await page.getByRole('region', { name: `${CONSOLE_TITLE} connects to` }).getByRole('heading', { level: 3 }).allTextContents()).toEqual(['Website logins']);
    expect(await page.locator('[data-browser-connection]').count()).toBe(1);

    await row.getByRole('link', { name: 'portal' }).click();
    await page.getByRole('heading', { name: 'portal', level: 1 }).waitFor();
    await page.locator('[data-connection-expired]').getByText('The session of portal expired at', { exact: false }).waitFor();
    // The owner sees two ways to log in, and logs out. Only an administrator changes the owner and the check setting.
    // "Log in here" opens the login view (#417). "Log in on your computer" opens the session file dialog (#912).
    expect(await page.locator('[data-login-way="here"]').getByRole('link', { name: 'Log in here' }).getAttribute('href')).toBe('/connections/portal/login');
    expect(await page.locator('[data-login-way="computer"]').getByRole('button', { name: 'Log in on your computer' }).count()).toBe(1);
    expect(await page.locator('[data-login-way]').count()).toBe(2);
    expect(await page.getByText('upload code', { exact: false }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Log out' }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Save the owner' }).count()).toBe(0);

    // The Inbox lists the expired connection with a link to its login view.
    await navLinks(page).getByText('Inbox', { exact: true }).click();
    const listed = page.locator('[data-inbox-connection="portal"]');
    await listed.waitFor();
    expect(await listed.getByRole('link', { name: 'Log in to portal' }).getAttribute('href')).toBe('/connections/portal/login');
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a member who opens the page of a connection of a different person sees the message with zelkova:adapters', async () => {
    const { page, problems } = await signedIn(instance.bob);
    // The API refuses the page of a connection that Bob does not own.
    await page.goto('/connections/portal');
    await page.getByText('This needs a permission that you do not have: zelkova:adapters.').waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: an administrator changes the owner and the check setting, and the page shows that a check with no owner does not run', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/connections');
    // An administrator sees each connection.
    await page.locator('[data-browser-connection="crm-web"]').waitFor();
    expect(await page.locator('[data-browser-connection]').count()).toBe(2);
    await page.locator('[data-browser-connection="crm-web"]').getByRole('link', { name: 'crm-web' }).click();
    await page.getByRole('heading', { name: 'crm-web', level: 1 }).waitFor();
    await expect.poll(() => page.locator('[data-connection-owner]').textContent(), PAGE_WAIT).toBe('No owner');

    await page.getByLabel('New owner').selectOption({ label: 'Dana (dana@example.com)' });
    await page.getByRole('button', { name: 'Save the owner' }).click();
    await expect.poll(() => page.locator('[data-connection-owner]').textContent(), PAGE_WAIT).toBe('Dana');
    expect((await instance.browser.connections.get(alice, 'crm-web')).owner).toBe(dana.id);

    await page.getByLabel('Cron expression').fill('0 7 * * *');
    await page.getByLabel('Time zone').fill('Asia/Seoul');
    await page.getByRole('button', { name: 'Save the check setting' }).click();
    await expect.poll(() => page.locator('[data-connection-check]').textContent(), PAGE_WAIT).toBe('0 7 * * * (Asia/Seoul)');
    expect((await instance.browser.connections.get(alice, 'crm-web')).check).toEqual({ cron: '0 7 * * *', timezone: 'Asia/Seoul', paused: false });

    // A suspension of the active owner Dana paused the check record, and her reactivation did not
    // turn it on (#607). This instance keeps no record, so a route of the browser sets `paused`.
    // check.test.ts tests the value of the API.
    const paused = '**/v1/browser-connections/crm-web';
    await page.route(paused, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { check: object | null };
      await route.fulfill({ response, json: { ...body, check: body.check === null ? null : { ...body.check, paused: true } } });
    });
    await page.reload();
    await page.locator('[data-connection-check]').getByText('a suspension of the owner paused it', { exact: false }).waitFor();
    await page.unroute(paused);
    await page.reload();
    await expect.poll(() => page.locator('[data-connection-check]').textContent(), PAGE_WAIT).toBe('0 7 * * * (Asia/Seoul)');

    // A wrong cron expression shows the error of the API, and nothing changes.
    await page.getByLabel('Cron expression').fill('not a cron');
    await page.getByRole('button', { name: 'Save the check setting' }).click();
    await expect.poll(() => page.locator('[data-connection-notice]').count()).toBe(0);
    expect((await instance.browser.connections.get(alice, 'crm-web')).check).toEqual({ cron: '0 7 * * *', timezone: 'Asia/Seoul', paused: false });

    // With no owner, the check setting stays, and the page shows that the check does not run.
    await page.getByLabel('New owner').selectOption({ label: 'No owner' });
    await page.getByRole('button', { name: 'Save the owner' }).click();
    await page.locator('[data-connection-check]').getByText('The check does not run', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Remove the check setting' }).click();
    await expect.poll(() => page.locator('[data-connection-check]').textContent(), PAGE_WAIT).toBe('None');
    expect(await instance.browser.connections.get(alice, 'crm-web')).toMatchObject({ owner: null, check: null });
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('connections: the data sources link a browser adapter to the page of its connection', async () => {
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/connections');
    await page.locator('[data-connection="portal-site"]').getByRole('link', { name: 'Open the connection portal' }).click();
    await page.getByRole('heading', { name: 'portal', level: 1 }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/connections/portal');
    expect(await page.locator('[data-connection="crm-db"]').count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an administrator sees the two ways to log in and no upload code; a log out needs a confirmation (#912)', async () => {
    const tab = await newTab();
    const { page } = tab;
    const posts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
    });
    await page.goto('/sign-in');
    await signIn(page, instance.alice);
    await landingHeading(page).waitFor();
    await page.goto('/connections/portal');
    await page.getByRole('heading', { name: 'portal', level: 1 }).waitFor();
    expect(await page.getByRole('link', { name: 'Log in here' }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Log in on your computer' }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Log in with the command line' }).count()).toBe(0);
    expect(await page.getByText('upload code', { exact: false }).count()).toBe(0);

    // The log out needs a confirmation that names the connection. Cancel changes nothing.
    await page.getByRole('button', { name: 'Log out' }).click();
    const confirm = page.getByRole('dialog', { name: 'Log out portal?' });
    await confirm.waitFor();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect((await instance.browser.connections.get(alice, 'portal')).status).toBe('expired');
    await page.getByRole('button', { name: 'Log out' }).click();
    await page.getByRole('dialog', { name: 'Log out portal?' }).getByRole('button', { name: 'Log out portal' }).click();
    await page.locator('[data-browser-status="needs-login"]').waitFor();
    expect(await instance.browser.connections.get(alice, 'portal')).toMatchObject({ status: 'needs-login', session: null });
    expect(posts.filter((path) => path.endsWith('/upload-codes'))).toEqual([]);
    expect(tab.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('an administrator gets the command of a session file, drops the file into the dialog, and sees the session check; the page keeps no copy (#887, #913)', async () => {
    await expire('portal');
    const { page, problems } = await signedIn(instance.alice);
    await page.goto('/connections/portal');
    await page.getByRole('heading', { name: 'portal', level: 1 }).waitFor();
    await page.getByRole('button', { name: 'Log in on your computer' }).click();
    const dialog = page.getByRole('dialog', { name: 'Session file for portal' });
    await dialog.waitFor();
    const command = await dialog.getByLabel('Command', { exact: true }).inputValue();
    const ticket = /--ticket (\S+)$/.exec(command)?.[1];
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(command).toBe(`npx -y @zelkovajs/adapter-browser@${version} login --ticket ${ticket}`);
    const { publicKey, ...values } = readSessionTicket(ticket!);
    expect(values).toMatchObject({ connection: 'portal', url: instance.url, loginUrl: 'https://portal.example.test/login', origins: ['https://portal.example.test'] });

    /** Drops a file on the zone of the dialog, as a person drops it from the file manager. */
    const drop = async (text: string): Promise<void> => {
      // The test code has no DOM types, so the page runs the script as a text.
      const data = await page.evaluateHandle(
        `(() => { const transfer = new DataTransfer(); transfer.items.add(new File([${JSON.stringify(text)}], 'portal-session-20261223-101112.json', { type: 'application/json' })); return transfer; })()`,
      );
      await dialog.locator('[data-session-file-drop]').dispatchEvent('drop', { dataTransfer: data });
    };
    // A file that is not JSON sends nothing.
    await drop('not json');
    await dialog.locator('[data-session-file-result]').getByText('The file is not a session file.', { exact: false }).waitFor();

    const file = sealSessionFile(SESSION, publicKey, 'portal');
    await drop(JSON.stringify(file));
    // The dialog stays open, and shows the result of the session check.
    await dialog.locator('[data-session-file-result]').getByText('The session check passed.', { exact: false }).waitFor();
    await page.locator('[data-browser-status="active"]').waitFor();
    expect(await page.content()).not.toContain(file.ciphertext);

    // The second upload of the same file fails, and the dialog shows the error.
    await drop(JSON.stringify(file));
    await dialog.getByText('The session file does not match a valid key of this connection.', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();

    // The page also takes the file without the dialog.
    const upload = page.getByLabel('Upload a session file');
    await upload.setInputFiles({ name: 'portal-session.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
    await page.getByText('The session file does not match a valid key of this connection.', { exact: false }).waitFor();
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('the starter of a run with a re-login wait sees the question and a "Log in" link, and no answer form', async () => {
    await instance.browser.connections.setOwner(alice, 'crm-web', instance.alice.id);
    await expire('crm-web');
    const { id } = await aliceReloginRun('crm-web');
    const { page, problems } = await signedIn(instance.alice);
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    await page.locator('[data-wait-question]').getByText('Log in to crm-web again.', { exact: false }).waitFor();
    expect(await page.locator('[data-relogin-link]').getAttribute('href')).toBe('/connections/crm-web/login');
    expect(await page.getByRole('button', { name: 'Send the answer' }).count()).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('after the owner is suspended, an administrator finds the connection in the Inbox, and her login ends the wait', async () => {
    await expire('portal');
    const { id, waitId } = await aliceReloginRun('portal');
    // The wait keeps Dana as its rule. Then Dana is suspended.
    await instance.identity.admin.suspend(alice, dana.id, 'Left the team.');

    const { page, problems } = await signedIn(instance.alice);
    await navLinks(page).getByText('Inbox', { exact: true }).click();
    const listed = page.locator('[data-inbox-connection="portal"]');
    await listed.waitFor();
    expect(await listed.getByRole('link', { name: 'Log in to portal' }).getAttribute('href')).toBe('/connections/portal/login');
    // The rule of the wait names Dana, but the run page also gives the administrator the "Log in" link.
    await page.goto(`/runs/${encodeURIComponent(id)}`);
    expect(await page.locator('[data-relogin-link]').getAttribute('href')).toBe('/connections/portal/login');

    // Alice logs in with the command line: the upload of a new session.
    const cookie = await instance.sessionCookie(instance.alice);
    const response = await fetch(`${instance.url}/v1/browser-connections/portal/session`, {
      method: 'PUT',
      headers: { cookie, origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify(SESSION),
    });
    expect(response.status).toBe(200);
    expect(await waitRow(waitId)).toEqual({ status: 'answered', answered_by: instance.alice.id });
    // The connection is active, so the Inbox no longer lists it.
    await page.goto('/inbox');
    await page.getByRole('heading', { name: 'Inbox', level: 1 }).waitFor();
    await expect.poll(() => listed.count(), PAGE_WAIT).toBe(0);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});

// The login view in the console (#417). The driver of the connection opens a page in a local Chromium, so the test
// sees each key and each click that reaches the site. The test in
// packages/adapter-browser/test/login-view.test.ts runs the view on the test worker.
describe('console in the browser: the login view', () => {
  let alice: Caller;
  /** The pages of the site that the driver opened. */
  const sites: Page[] = [];
  /** The state that the session check gives after a login. */
  const LOGGED_IN = { cookies: [{ name: 'sid', value: 'view-7c2e', domain: 'crm.example.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] };

  beforeAll(async () => {
    alice = { accountId: instance.alice.id, accountKind: 'person', via: { kind: 'session' } };
    await instance.browser.connections.setOwner(alice, 'crm-web', instance.bob.id);
    await instance.browser.connections.logOut(alice, 'crm-web');
    instance.browser.drivers.set('crm-web', {
      check: async () => null,
      async openLoginView(_state, viewport) {
        const context = await browser.newContext({ viewport });
        contexts.push(context);
        // The site of the connection: a form with two fields, a password field and a text, and at /long a page that is longer than the view.
        await context.route('**/*', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: route.request().url().endsWith('/long')
              ? '<div style="height: 3000px">Long</div>'
              : '<p id="hint">ID A-7</p><p id="other">Code 4411</p><form><input id="user" autocomplete="off"><input id="note" autocomplete="off"><input id="pass" type="password" autocomplete="off"></form>',
          }),
        );
        const page = await context.newPage();
        sites.push(page);
        const cdp = await context.newCDPSession(page);
        await page.goto('https://crm.example.test/');
        return {
          send: (method, params) => cdp.send(method as never, params as never) as Promise<unknown>,
          onFrame: (listener) => cdp.on('Page.screencastFrame', (frame) => listener({ data: frame.data, sessionId: frame.sessionId })),
          onNavigate: (listener) => page.on('framenavigated', () => listener()),
          // The login is complete when both fields hold the values of the test.
          loggedIn: async () =>
            (await page.inputValue('#user')) === 'bob' && (await page.inputValue('#note')) === 'note 안녕' ? LOGGED_IN : null,
          close: () => context.close(),
        };
      },
    });
  }, BROWSER_TIMEOUT_MS);

  /** Clicks the screen of the view at the field of the site. */
  async function clickField(view: Page, site: Page, selector: string): Promise<void> {
    const field = await site.locator(selector).boundingBox();
    const screen = await view.locator('canvas').boundingBox();
    const size = site.viewportSize();
    if (field === null || screen === null || size === null) throw new Error('The field or the screen has no box.');
    await view.mouse.click(screen.x + ((field.x + 5) * screen.width) / size.width, screen.y + ((field.y + field.height / 2) * screen.height) / size.height);
  }

  it('the owner clicks and types in the view, an input method gives Korean text, and the saved session opens the connection page', async () => {
    const { page, problems } = await signedIn(instance.bob);
    await page.goto('/connections/crm-web');
    await page.getByRole('link', { name: 'Log in here' }).click();
    await page.getByRole('heading', { name: 'Log in to crm-web', level: 1 }).waitFor();
    await page.locator('[data-login-view-size]').getByText('Screen size:', { exact: false }).waitFor();
    const site = sites.at(-1)!;
    expect(site.viewportSize()!.width).toBeLessThanOrEqual(1280);

    await clickField(page, site, '#user');
    await expect.poll(() => site.evaluate('document.activeElement?.id')).toBe('user');
    await page.keyboard.type('bob');
    await page.keyboard.press('Tab');
    await page.keyboard.type('note ');
    // An input method composition in the textarea of the view, as CDP emulates it. Decision
    // 0008, check 6, used the same emulation. A person still checks a real input method.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '안녕', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '안녕' });
    await expect.poll(() => site.inputValue('#user')).toBe('bob');
    await expect.poll(() => site.inputValue('#note')).toBe('note 안녕');

    // The view runs the session check at most every 5 seconds, then saves the session.
    await page.locator('[data-connection-notice]').getByText('The login is complete.', { exact: false }).waitFor({ timeout: 20_000 });
    expect(new URL(page.url()).pathname).toBe('/connections/crm-web');
    expect(await instance.browser.connections.get(alice, 'crm-web')).toMatchObject({ status: 'active', session: { updatedBy: instance.bob.id } });
    expect(site.isClosed()).toBe(true);
    // The console draws on a canvas and keeps the keys in a textarea, so the Content-Security-Policy reports nothing.
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('the URL bar, Back and Forward follow the page, and a drag of the scrollbar scrolls the page (#885)', async () => {
    await instance.browser.connections.logOut(alice, 'crm-web');
    const { page, problems } = await signedIn(instance.bob);
    /** Each change goes from the site through the core to the console, so a busy machine needs time. */
    const slow = { timeout: 10_000 };
    await page.goto('/connections/crm-web/login');
    await page.locator('[data-login-view-size]').waitFor();
    const url = page.getByRole('textbox', { name: 'The URL of the page' });
    const back = page.getByRole('button', { name: 'Back', exact: true });
    const forward = page.getByRole('button', { name: 'Forward', exact: true });
    await expect.poll(() => url.inputValue(), slow).toBe('https://crm.example.test/');
    expect(await url.getAttribute('readonly')).not.toBeNull();
    expect(await back.isDisabled()).toBe(true);
    expect(await forward.isDisabled()).toBe(true);
    // The form fits the view, so the view shows no scrollbar.
    expect(await page.locator('[data-login-view-scrollbar]').count()).toBe(0);

    const site = sites.at(-1)!;
    await site.goto('https://crm.example.test/long');
    await expect.poll(() => url.inputValue(), slow).toBe('https://crm.example.test/long');
    await expect.poll(() => back.isDisabled(), slow).toBe(false);
    expect(await forward.isDisabled()).toBe(true);

    // The page is longer than the view, so the view shows a vertical scrollbar.
    const thumb = page.locator('[data-login-view-scrollbar="y"] > div');
    await thumb.waitFor();
    expect(await page.locator('[data-login-view-scrollbar="x"]').count()).toBe(0);
    expect(await thumb.getAttribute('style')).toContain('top: 0%');
    const box = (await thumb.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 100, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => site.evaluate('window.scrollY'), slow).toBeGreaterThan(0);
    // The thumb follows the scroll position of the page.
    await expect.poll(() => thumb.getAttribute('style'), slow).not.toContain('top: 0%');

    await back.click();
    await expect.poll(() => site.url(), slow).toBe('https://crm.example.test/');
    await expect.poll(() => url.inputValue(), slow).toBe('https://crm.example.test/');
    await expect.poll(() => forward.isDisabled(), slow).toBe(false);
    expect(await back.isDisabled()).toBe(true);
    await expect.poll(() => page.locator('[data-login-view-scrollbar]').count(), slow).toBe(0);
    await forward.click();
    await expect.poll(() => site.url(), slow).toBe('https://crm.example.test/long');
    await expect.poll(() => url.inputValue(), slow).toBe('https://crm.example.test/long');

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => site.isClosed(), slow).toBe(true);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('Ctrl+V and the Paste button fill the fields of the site, also after a click on Back; Ctrl+C and the Copy button copy the selected text (#910)', async () => {
    await instance.browser.connections.logOut(alice, 'crm-web');
    const { page, problems } = await signedIn(instance.bob);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const slow = { timeout: 10_000 };
    await page.goto('/connections/crm-web/login');
    await page.locator('[data-login-view-size]').waitFor();
    const site = sites.at(-1)!;
    const clipboard = (text: string) => page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(text)})`);

    // Ctrl+V or Cmd+V in the view.
    await clickField(page, site, '#user');
    await expect.poll(() => site.evaluate('document.activeElement?.id'), slow).toBe('user');
    await clipboard('ada-7');
    await page.keyboard.press('ControlOrMeta+V');
    await expect.poll(() => site.inputValue('#user'), slow).toBe('ada-7');
    // The Paste button.
    await clickField(page, site, '#pass');
    await expect.poll(() => site.evaluate('document.activeElement?.id'), slow).toBe('pass');
    await clipboard('pw 안녕');
    await page.getByRole('button', { name: 'Paste' }).click();
    await expect.poll(() => site.inputValue('#pass'), slow).toBe('pw 안녕');

    // After a click on Back, Ctrl+V still goes to the focused field of the site.
    await site.goto('https://crm.example.test/long');
    const back = page.getByRole('button', { name: 'Back', exact: true });
    await expect.poll(() => back.isDisabled(), slow).toBe(false);
    await back.click();
    await expect.poll(() => site.url(), slow).toBe('https://crm.example.test/');
    await site.locator('#user').waitFor();
    await site.focus('#user');
    await clipboard('after-back');
    await page.keyboard.press('ControlOrMeta+V');
    await expect.poll(() => site.inputValue('#user'), slow).toBe('after-back');
    // Also after a click on the URL bar.
    await page.getByRole('textbox', { name: 'The URL of the page' }).click();
    await site.focus('#pass');
    await clipboard('after-url');
    await page.keyboard.press('ControlOrMeta+V');
    await expect.poll(() => site.inputValue('#pass'), slow).toBe('after-url');

    // Ctrl+C or Cmd+C copies the selected text of the page.
    const select = (id: string) =>
      site.evaluate(`document.activeElement?.blur(); document.getSelection().selectAllChildren(document.getElementById('${id}'))`);
    await select('hint');
    await page.getByRole('textbox', { name: 'The keys for crm-web' }).focus();
    await page.keyboard.press('ControlOrMeta+C');
    await expect.poll(() => page.evaluate('navigator.clipboard.readText()'), slow).toBe('ID A-7');
    // The Copy button.
    await select('other');
    await page.getByRole('button', { name: 'Copy' }).click();
    await expect.poll(() => page.evaluate('navigator.clipboard.readText()'), slow).toBe('Code 4411');
    // A password field gives no text, and the view says so.
    await site.evaluate("document.querySelector('#pass').focus(); document.querySelector('#pass').select()");
    expect(await site.evaluate('document.activeElement?.id')).toBe('pass');
    await page.getByRole('button', { name: 'Copy' }).click();
    await page.locator('[data-login-view-clip]').getByText('The page gave no text.', { exact: false }).waitFor(slow);
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe('Code 4411');

    // Without the permission, the browser refuses the read of the clipboard, and the view says so.
    await page.context().clearPermissions();
    await page.getByRole('button', { name: 'Paste' }).click();
    await page.locator('[data-login-view-clip]').getByText('use Ctrl+V or Cmd+V', { exact: false }).waitFor(slow);

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => site.isClosed(), slow).toBe(true);
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  it('a second person sees who has the view open; Cancel closes the view and saves nothing', async () => {
    await instance.browser.connections.logOut(alice, 'crm-web');
    const owner = await signedIn(instance.bob);
    await owner.page.goto('/connections/crm-web/login');
    await owner.page.locator('[data-login-view-size]').waitFor();
    const site = sites.at(-1)!;

    const admin = await signedIn(instance.alice);
    await admin.page.goto('/connections/crm-web/login');
    await admin.page.locator('[data-login-view-notice="busy"]').getByText(`${instance.bob.displayName} has the login view`, { exact: false }).waitFor();
    expect(sites.at(-1)).toBe(site);

    await owner.page.getByRole('button', { name: 'Cancel' }).click();
    await owner.page.getByRole('heading', { name: 'crm-web', level: 1 }).waitFor();
    await expect.poll(() => site.isClosed()).toBe(true);
    expect(await instance.browser.connections.get(alice, 'crm-web')).toMatchObject({ status: 'needs-login', session: null });

    // After the cancel, the second person opens the view.
    await admin.page.getByRole('button', { name: 'Open the login view again' }).click();
    await admin.page.locator('[data-login-view-size]').waitFor();
    // A person who leaves the page closes the view too.
    await admin.page.goto('/connections');
    await expect.poll(() => sites.at(-1)!.isClosed()).toBe(true);
    expect(owner.problems).toEqual([]);
    expect(admin.problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});

// The page Secrets: with the `database` secret store, the form
// has a write-only value field (#712). No page and no response
// holds a value after the save.
describe('console in the browser: the database secret store', () => {
  let stored: Instance;

  beforeAll(async () => {
    stored = await startInstance(consoleRoot, { secretStore: 'database' });
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    await stored?.close();
  }, BROWSER_TIMEOUT_MS);

  it('secrets: an owner adds a secret and replaces the CRM password; the page sends each value once and never shows it after the save', async () => {
    const ADDED = 'model-key-db-1';
    const NEW_PASSWORD = 'crm-password-db-2';
    expect(await stored.crmCredential()).toBe(CRM_PASSWORD);
    const { page, problems } = await newTab(stored.url);
    await page.goto('/sign-in');
    await signIn(page, stored.alice);
    await landingHeading(page).waitFor();
    const bodies: Promise<string>[] = [];
    page.on('response', (response) => bodies.push(response.text().catch(() => '')));
    const puts: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT') puts.push(request.postDataJSON());
    });

    await page.goto('/admin/secrets');
    await page.getByRole('heading', { name: 'Secrets', level: 1 }).waitFor();
    expect(await page.locator('[data-store-id]').textContent()).toBe('database');
    // The form has a password field for the value, and no field for a reference.
    const value = page.getByLabel('Value', { exact: true });
    expect(await value.getAttribute('type')).toBe('password');
    expect(await page.getByLabel('Reference', { exact: true }).count()).toBe(0);

    // A new secret.
    await page.getByLabel('Name', { exact: true }).fill('model.extra');
    await value.fill(ADDED);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Zelkova saved the value of model.extra.').waitFor();
    await page.locator('[data-secret="model.extra"]').waitFor();
    expect(await value.inputValue()).toBe('');

    // A new value for the CRM password. The next CRM operation uses it, with no restart.
    const crm = page.locator('[data-secret="connection.crm-db"]');
    await rowAction(page, 'connection.crm-db', 'Change');
    await expect.poll(() => page.getByLabel('Name', { exact: true }).inputValue()).toBe('connection.crm-db');
    expect(await value.inputValue()).toBe('');
    await value.fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Zelkova saved the value of connection.crm-db.').waitFor();
    expect(await value.inputValue()).toBe('');
    await expect.poll(() => stored.crmCredential(), PAGE_WAIT).toBe(NEW_PASSWORD);
    // The page sent each value once, and no reference.
    expect(puts).toEqual([
      { value: ADDED },
      { value: NEW_PASSWORD },
    ]);

    // No page holds a value after the save, also after a reload. No response holds a value.
    const values = [ADDED, NEW_PASSWORD, CRM_PASSWORD, FAKE_CLIENT_SECRET];
    for (const item of values) expect(await page.content(), item).not.toContain(item);
    await page.reload();
    await crm.locator('[data-last-read="ok"]').waitFor();
    expect(await value.inputValue()).toBe('');
    const texts = await Promise.all(bodies);
    const content = await page.content();
    for (const item of values) {
      expect(texts.filter((text) => text.includes(item)), item).toEqual([]);
      expect(content, item).not.toContain(item);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  // Issue 733: a value with more than one line, such as a PEM key, goes from a text area.
  it('secrets: an owner saves a value with more than one line from the text area; the PUT body keeps each line break', async () => {
    const LINES = ['-----BEGIN PRIVATE KEY-----', 'pem-line-db-1-MIIEvQIBADANBg', 'pem-line-db-2-kqhkiG9w0BAQEF', '-----END PRIVATE KEY-----'];
    const PEM = `${LINES.join('\n')}\n`;
    const { page, problems } = await newTab(stored.url);
    await page.goto('/sign-in');
    await signIn(page, stored.alice);
    await landingHeading(page).waitFor();
    const bodies: Promise<string>[] = [];
    page.on('response', (response) => bodies.push(response.text().catch(() => '')));
    const puts: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT') puts.push(request.postDataJSON());
    });

    await page.goto('/admin/secrets');
    await page.getByRole('heading', { name: 'Secrets', level: 1 }).waitFor();
    const value = page.getByLabel('Value', { exact: true });
    expect(await value.getAttribute('type')).toBe('password');
    // The check box replaces the password field with a text area.
    await page.getByRole('checkbox', { name: 'The value has more than one line' }).click();
    const area = page.locator('textarea#secret-value');
    await area.waitFor();
    expect(await page.locator('input#secret-value').count()).toBe(0);
    expect(await area.getAttribute('spellcheck')).toBe('false');
    expect(await area.getAttribute('autocomplete')).toBe('off');

    await page.getByLabel('Name', { exact: true }).fill('adapter.pem');
    await area.fill(PEM);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Zelkova saved the value of adapter.pem.').waitFor();
    await page.locator('[data-secret="adapter.pem"]').waitFor();
    expect(await area.inputValue()).toBe('');
    expect(puts).toEqual([{ value: PEM }]);

    // No page holds a line of the value after the save, also after a reload. No response holds one.
    const items = LINES.slice(1, 3);
    for (const item of items) expect(await page.content(), item).not.toContain(item);
    await page.reload();
    await page.locator('[data-secret="adapter.pem"]').waitFor();
    const texts = await Promise.all(bodies);
    const content = await page.content();
    for (const item of items) {
      expect(texts.filter((text) => text.includes(item)), item).toEqual([]);
      expect(content, item).not.toContain(item);
    }
    expect(problems).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});
