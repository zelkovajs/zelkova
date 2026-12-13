import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserConnectionAdapter } from '@zelkovajs/adapter-kit/contracts';
import { ZelkovaModule, defineRoles } from '@zelkovajs/core';
import type { AccountId, Caller } from '@zelkovajs/core/contracts';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import { chromium } from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserAdapter } from '../src/index.js';
import type { BrowserAdapterConfig } from '../src/index.js';
import { main } from '../src/login.js';
import type { LoginOptions } from '../src/login.js';
import { startSite } from './support/site.js';
import type { FakeSite } from './support/site.js';
import { hasChromium, startLocalWorker } from './support/worker.js';
import type { LocalWorker } from './support/worker.js';

// The acceptance tests 26 and 27 of SPECS.md, section "Browser connections" (#412). The
// command `zelkova-browser login` runs against `startTestInstance`, a local browser
// worker and a fake site on 127.0.0.1. A headless Chromium and a scripted login take
// the place of the person.

/** The origin of the fake site. */
let portal = 'http://127.0.0.1:9';

@BrowserAdapter({ kind: 'test-login-portal' })
class PortalAdapter {
  async isLoggedIn(page: Page): Promise<boolean> {
    await page.goto(`${portal}/account`);
    return (await page.locator('#logout').count()) > 0;
  }
}
const Portal = PortalAdapter as unknown as new (config: BrowserAdapterConfig) => BrowserConnectionAdapter;

describe('zelkova-browser login: the arguments', () => {
  const streams = () => {
    const text = { out: '', err: '' };
    return { text, streams: { out: (t: string) => (text.out += t), err: (t: string) => (text.err += t), in: new PassThrough() } };
  };

  it('prints the usage and exits with 2 for wrong arguments', async () => {
    for (const args of [[], ['login'], ['login', 'portal'], ['login', 'portal', '--url'], ['logout', 'portal', '--url', 'https://z.test']]) {
      const { text, streams: s } = streams();
      expect(await main(args, s)).toBe(2);
      expect(text.err).toContain('Usage: zelkova-browser login <connection> --url <instance URL>');
    }
  });

  it('refuses plain http to a different computer before it asks for the code', async () => {
    const { text, streams: s } = streams();
    expect(await main(['login', 'portal', '--url', 'http://zelkova.example.test'], s)).toBe(1);
    expect(text.err).toBe('The instance URL must use https. Plain http is only for localhost.\n');
  });

  it('reads the code with hidden input on a terminal, and gives the terminal back', async () => {
    const { text, streams: s } = streams();
    const modes: boolean[] = [];
    Object.assign(s.in, { isTTY: true, setRawMode: (mode: boolean) => modes.push(mode) });
    const headers: string[] = [];
    const refuse: typeof fetch = async (_url, init) => {
      headers.push(new Headers(init?.headers).get('zelkova-upload-code') ?? '');
      return new Response(JSON.stringify({ error: { code: 'unauthenticated', message: 'The upload code is not valid. Create a new code.' } }), { status: 401 });
    };
    const exit = main(['login', 'portal', '--url', 'https://zelkova.example.test'], s, { fetch: refuse });
    // A typo, a backspace, then Enter.
    s.in.write('zbu_abcx\u007f\r');
    expect(await exit).toBe(1);
    expect(modes).toEqual([true, false]);
    expect(headers).toEqual(['zbu_abc']);
    expect(text.err).not.toContain('zbu_abc');
    // The server message also asks for a new code. The command states the instruction once.
    expect(text.err.endsWith('The upload code is not valid. Create a new upload code on the Connections page, and run the command again.\n')).toBe(true);
    expect(text.err.match(/create a new/gi)).toHaveLength(1);
  });

  it('gives the install commands of the Chromium build of its playwright-core when Chromium does not start', async () => {
    const { text, streams: s } = streams();
    const { version } = createRequire(import.meta.url)('playwright-core/package.json') as { version: string };
    const connection: typeof fetch = async () =>
      new Response(JSON.stringify({ name: 'portal', status: 'needs_login', loginUrl: 'https://portal.test/login', origins: ['https://portal.test'], inUse: true }));
    const exit = main(['login', 'portal', '--url', 'https://zelkova.example.test'], s, { fetch: connection, launch: () => Promise.reject(new Error('no Chromium')) });
    s.in.write('zbu_abc\n');
    expect(await exit).toBe(1);
    expect(text.err).toContain(
      `The command cannot start Chromium. Run "npx playwright-core@${version} install chromium". In a pnpm project, run "pnpm dlx playwright-core@${version} install chromium". Then run the command again.\n`,
    );
  });
});

describe.skipIf(!hasChromium())('zelkova-browser login, against a test instance', () => {
  let worker: LocalWorker;
  let site: FakeSite;
  let instance: TestInstance;
  let dir: string;
  let owner: Caller;

  beforeAll(async () => {
    worker = await startLocalWorker();
    site = await startSite();
    portal = site.origin;
    dir = await mkdtemp(join(tmpdir(), 'zelkova-browser-login-'));

    @ZelkovaModule({
      roles: defineRoles({ 'portal-user': ['connections:portal'] }),
      adapters: { portal: configureAdapter(Portal, { connection: 'portal', origins: [site.origin], loginUrl: `${site.origin}/login` }) },
    })
    class PortalModule {}

    instance = await startTestInstance(PortalModule, {
      cwd: dir,
      consoleRoot: null,
      env: { ZELKOVA__BROWSER__WORKER_URL: worker.settings.url, ZELKOVA_BROWSER_WORKER_SECRET: worker.settings.secret },
    });
    const modules = instance.app.modules()!;
    // The instance has no setting for the filter proxy of a local worker, so the test binds
    // a second adapter with the proxy of the local worker, and gives its driver to the module.
    const local = new Portal({ connection: 'portal', origins: [site.origin], loginUrl: `${site.origin}/login` });
    modules.browser.drivers.set('portal', local.bind(modules.browser.sessions, worker.settings, { maxDownloadBytes: 1024 }));

    const { account } = await modules.identity.createOwner({ email: 'ada@example.com', displayName: 'Ada' });
    await modules.store.db.updateTable('accounts').set({ status: 'active' }).where('id', '=', account.id).execute();
    owner = { accountId: account.id as AccountId, accountKind: 'person', via: { kind: 'session' } };
  }, 120_000);

  afterAll(async () => {
    await instance?.close();
    await site?.close();
    await worker?.close();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  const modules = () => instance.app.modules()!;
  const newCode = async (): Promise<string> =>
    (await modules().access.scope(() => modules().browser.connections.createUploadCode(owner, 'portal'))).code;
  const status = async (): Promise<string> => (await modules().access.scope(() => modules().browser.connections.get(owner, 'portal'))).status;

  /**
   * Runs the command with a headless Chromium. When the command asks for Enter, `login`
   * runs on the page of the command, and the test presses Enter.
   */
  async function run(code: string, login: (page: Page) => Promise<void>, options: Pick<LoginOptions, 'fetch'> = {}) {
    const input = new PassThrough();
    const text = { out: '', err: '' };
    let browser: Browser | null = null;
    let prompts = 0;
    const err = (t: string): void => {
      text.err += t;
      if (t.startsWith('Paste the upload code')) input.write(`${code}\n`);
      if (t.includes('press Enter here') || t.includes('Press Enter to send')) {
        prompts += 1;
        const page = browser!.contexts()[0]!.pages()[0]!;
        void login(page).then(() => input.write('\n'));
      }
    };
    const exit = await main(['login', 'portal', '--url', instance.url], { out: (t) => (text.out += t), err, in: input }, {
      launch: async () => (browser = await chromium.launch({ headless: true })),
      ...options,
    });
    return { exit, text, prompts, browser: browser as Browser | null };
  }

  it('acceptance 26: a scripted login sends the session, the status is active, and the admin entry names the creator of the code', async () => {
    expect(await status()).toBe('needs-login');
    const code = await newCode();
    const result = await run(code, async (page) => {
      await page.goto(`${site.origin}/sign-in`);
    });
    expect(result.text.err).not.toContain('failed');
    expect(result.exit).toBe(0);
    expect(result.text.out).toBe('The status of portal is active.\n');
    expect(await status()).toBe('active');
    // The command closed its browser.
    expect(result.browser?.isConnected()).toBe(false);
    // The stored session is the session of the login.
    const { state } = await modules().browser.sessions.read('portal');
    expect(state?.cookies.map((cookie) => cookie['value'])).toEqual([site.lastCookie]);

    await modules().logger.flush();
    const logs = await modules().access.scope(() => modules().logger.query(owner, { limit: 200 }));
    const saved = logs.items.find((item) => item.meta?.['action'] === 'browser.session-saved');
    expect(saved).toMatchObject({ kind: 'admin', accountId: owner.accountId, meta: { target: 'portal', via: 'cli' } });
    // No output line and no log entry holds the code or the cookie.
    const all = `${result.text.out}${result.text.err}${JSON.stringify(logs.items)}`;
    expect(all).not.toContain(code);
    expect(all).not.toContain(site.lastCookie!);
  });

  it('acceptance 27: a session that fails the check is invalid_input, and the stored session and the status stay', async () => {
    const before = await modules().browser.sessions.read('portal');
    expect(await status()).toBe('active');
    const code = await newCode();
    // The browser holds a cookie of the site that the site does not know.
    const result = await run(code, (page) => page.context().addCookies([{ name: 'sid', value: 'not-a-session', url: site.origin }]));
    expect(result.exit).toBe(1);
    expect(result.text.err).toContain('The session did not pass the session check of the connection.');
    expect(result.text.err).toContain('Create a new upload code on the Connections page');
    expect(result.text.out).toBe('');
    expect(await status()).toBe('active');
    expect(await modules().browser.sessions.read('portal')).toEqual(before);
    expect(result.text.err).not.toContain(code);
  });

  it('an Enter before the login sends nothing, and the command asks again', async () => {
    const code = await newCode();
    let logins = 0;
    const result = await run(code, async (page) => {
      // The first Enter comes before the login.
      if ((logins += 1) === 2) await page.goto(`${site.origin}/sign-in`);
    });
    expect(result.exit).toBe(0);
    expect(result.prompts).toBe(2);
    expect(result.text.err).toContain('The browser holds no session of the site.');
    expect(await status()).toBe('active');
  });

  it('stops before it opens the browser for a connection that the code no longer declares', async () => {
    const code = await newCode();
    const unused: typeof fetch = async (url, init) => {
      const reply = await fetch(url, init);
      return new Response(JSON.stringify({ ...((await reply.json()) as object), inUse: false }), { status: reply.status });
    };
    const result = await run(code, async () => {}, { fetch: unused });
    expect(result.exit).toBe(1);
    expect(result.text.err).toContain('The code of the application no longer declares the connection portal.');
    expect(result.browser).toBeNull();
  });

  it('after 503, it asks for Enter and sends again; a used code gets 401', async () => {
    const code = await newCode();
    let puts = 0;
    const flaky: typeof fetch = async (url, init) => {
      if (init?.method === 'PUT' && (puts += 1) === 1) {
        const body = { error: { code: 'source_unavailable', message: 'No browser context is free.', details: { reason: 'context_limit' } } };
        return new Response(JSON.stringify(body), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return fetch(url, init);
    };
    const result = await run(code, (page) => page.goto(`${site.origin}/sign-in`).then(() => {}), { fetch: flaky });
    expect(result.exit).toBe(0);
    expect(result.prompts).toBe(2);
    expect(result.text.err).toContain('No browser context is free.\nPress Enter to send the session again: ');
    expect(puts).toBe(2);

    const again = await run(code, async () => {});
    expect(again.exit).toBe(1);
    expect(again.text.err.endsWith('The upload code is not valid. Create a new upload code on the Connections page, and run the command again.\n')).toBe(true);
    expect(again.text.err.match(/create a new/gi)).toHaveLength(1);
    // The GET failed, so the command opened no browser.
    expect(again.browser).toBeNull();
  });
});
