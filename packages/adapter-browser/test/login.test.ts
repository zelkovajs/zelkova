import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { configureAdapter, createSessionFileKeys, openSessionFile } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserConnectionAdapter, SessionFile } from '@zelkovajs/adapter-kit/contracts';
import { ZelkovaModule, defineRoles } from '@zelkovajs/core';
import type { AccountId, Caller } from '@zelkovajs/core/contracts';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import { chromium } from 'playwright-core';
import type { Browser, LaunchOptions, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserAdapter } from '../src/index.js';
import type { BrowserAdapterConfig } from '../src/index.js';
import { DEVICE_BOUND_SESSION_FEATURES, launchOptions, main } from '../src/login.js';
import type { LoginOptions } from '../src/login.js';
import { startSite } from './support/site.js';
import type { FakeSite } from './support/site.js';
import { freePort, hasChromium, startLocalWorker } from './support/worker.js';
import type { LocalWorker } from './support/worker.js';

// The tests of the CLI login (#412). The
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
    for (const args of [
      [],
      ['login'],
      ['login', 'portal'],
      ['login', 'portal', '--url'],
      ['logout', 'portal', '--url', 'https://z.test'],
      ['login', 'portal', '--url', 'https://z.test', '--identity-proxy', '--identity-proxy'],
      ['login', 'portal', '--url', 'https://z.test', '--proxy'],
      ['login', 'portal', '--url', '--identity-proxy'],
      ['login', 'portal', '--url', 'https://z.test', '--channel', 'chrome', '--executable-path', '/usr/bin/chrome'],
      ['login', 'portal', '--url', 'https://z.test', '--channel', 'chrome', '--channel', 'msedge'],
      ['login', 'portal', '--url', 'https://z.test', '--browser-arg'],
      ['login', 'portal', '--url', 'https://z.test', '--no-device-bound-sessions', '--no-device-bound-sessions'],
      // The session file mode needs each of its flags, and it has no identity proxy.
      ['login', 'portal', '--url', 'https://z.test', '--session-file', 'a.json'],
      ['login', 'portal', '--url', 'https://z.test', '--session-file', 'a.json', '--public-key', 'k', '--login-url', 'https://p.test/'],
      ['login', 'portal', '--url', 'https://z.test', '--session-file', 'a.json', '--public-key', 'k', '--login-url', 'https://p.test/', '--origin', 'https://p.test', '--identity-proxy'],
      ['login', 'portal', '--url', 'https://z.test', '--session-file', 'a.json', '--session-file', 'b.json', '--public-key', 'k', '--login-url', 'https://p.test/', '--origin', 'https://p.test'],
      // With --cdp-url, the command starts no browser, so it refuses each launch flag (#896).
      ['login', 'portal', '--url', 'https://z.test', '--cdp-url', 'http://127.0.0.1:9222', '--channel', 'chrome'],
      ['login', 'portal', '--url', 'https://z.test', '--cdp-url', 'http://127.0.0.1:9222', '--executable-path', '/usr/bin/chrome'],
      ['login', 'portal', '--url', 'https://z.test', '--cdp-url', 'http://127.0.0.1:9222', '--browser-arg', '--lang=de'],
      ['login', 'portal', '--url', 'https://z.test', '--cdp-url', 'http://127.0.0.1:9222', '--no-device-bound-sessions'],
      ['login', 'portal', '--url', 'https://z.test', '--cdp-url', 'http://127.0.0.1:9222', '--cdp-url', 'http://127.0.0.1:9223'],
    ]) {
      const { text, streams: s } = streams();
      expect(await main(args, s)).toBe(2);
      expect(text.err).toContain('Usage: zelkova-browser login <connection> --url <instance URL> [--identity-proxy]');
      expect(text.err).toContain('[--no-device-bound-sessions]');
    }
  });

  it('refuses plain http to a different computer before it asks for the code', async () => {
    const { text, streams: s } = streams();
    expect(await main(['login', 'portal', '--url', 'http://zelkova.example.test'], s)).toBe(1);
    expect(text.err).toBe('The instance URL must use https. Plain http is only for localhost.\n');
  });

  it('refuses a --cdp-url off this computer before it asks for the code (#896)', async () => {
    for (const address of ['http://192.168.1.5:9222', 'ws://chrome.example.test:9222/devtools/browser/x', 'https://127.0.0.1:9222', 'not a URL']) {
      const { text, streams: s } = streams();
      const launch = () => Promise.reject(new Error('The command started a browser.'));
      expect(await main(['login', 'portal', '--url', 'https://z.test', '--cdp-url', address], s, { launch })).toBe(1);
      expect(text.err).toBe('The --cdp-url must be an http or ws address on localhost, 127.0.0.1 or [::1].\n');
    }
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

  it('follows no redirect, and names --identity-proxy for a refusal of a server in front of the instance', async () => {
    const { text, streams: s } = streams();
    const redirects: RequestInit['redirect'][] = [];
    const proxy: typeof fetch = async (_url, init) => {
      redirects.push(init?.redirect);
      return new Response(null, { status: 302, headers: { location: 'https://sign-in.example.test/' } });
    };
    const exit = main(['login', 'portal', '--url', 'https://zelkova.example.test'], s, { fetch: proxy });
    s.in.write('zbu_abc\n');
    expect(await exit).toBe(1);
    expect(redirects).toEqual(['manual']);
    expect(text.err).toContain('The instance answered with the status 302. If an identity proxy protects the instance, run the command with --identity-proxy, and sign in to the proxy.\n');
  });

  it('asks for a new code after a gateway error of the PUT, because the instance possibly used the code', async () => {
    const { text, streams: s } = streams();
    const gateway: typeof fetch = async (_url, init) =>
      init?.method === 'PUT'
        ? new Response('<html>Gateway Timeout</html>', { status: 504 })
        : new Response(JSON.stringify({ name: 'portal', status: 'needs_login', loginUrl: 'about:blank', origins: ['https://portal.test'], inUse: true }));
    const page = { goto: async () => null };
    const context = { newPage: async () => page, storageState: async () => ({ cookies: [{ name: 'sid', value: 'x', domain: 'portal.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] }) };
    const browser = { newContext: async () => context, close: async () => {} } as unknown as Browser;
    const exit = main(['login', 'portal', '--url', 'https://zelkova.example.test'], s, { fetch: gateway, launch: async () => browser });
    s.in.write('zbu_abc\n\n');
    expect(await exit).toBe(1);
    expect(text.err).toContain('The instance answered with the status 504. Create a new upload code on the Connections page, and run the command again.\n');
  });

  describe('the session file mode (#887)', () => {
    const cookie = 'cookie-value-5d1e';
    const page = { goto: async () => null };
    const context = {
      newPage: async () => page,
      storageState: async () => ({
        cookies: [
          { name: 'sid', value: cookie, domain: 'portal.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
          { name: 'other', value: 'tracker', domain: 'tracker.test', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
        ],
        origins: [],
      }),
    };
    const browser = { newContext: async () => context, close: async () => {} } as unknown as Browser;
    const noRequest: typeof fetch = () => Promise.reject(new Error('The file mode sent a request.'));
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'zelkova-session-file-'));
    });
    afterAll(() => rm(dir, { recursive: true, force: true }));

    const runFile = async (path: string, publicKey: string, origins = ['https://portal.test']) => {
      const { text, streams: s } = streams();
      const flags = ['--session-file', path, '--public-key', publicKey, '--login-url', 'https://portal.test/login', ...origins.flatMap((o) => ['--origin', o])];
      const exit = main(['login', 'portal', '--url', 'https://zelkova.example.test', ...flags], s, { fetch: noRequest, launch: async () => browser });
      s.in.write('\n');
      return { exit: await exit, text };
    };

    it('writes the encrypted session of the allowed origins with the mode 0600, and sends no request', async () => {
      const keys = createSessionFileKeys();
      const path = join(dir, 'portal.json');
      const { exit, text } = await runFile(path, keys.publicKey);
      expect(text.err).not.toContain('failed');
      expect(exit).toBe(0);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      const raw = await readFile(path, 'utf8');
      // The file holds no cookie value as plain text, and no output line holds the session.
      expect(raw).not.toContain(cookie);
      expect(`${text.out}${text.err}`).not.toContain(cookie);
      expect(text.out).toContain('Delete the file after the upload.');
      const state = openSessionFile(JSON.parse(raw) as SessionFile, keys.privateKey, 'portal') as { cookies: Array<{ value: string }> };
      expect(state.cookies.map((c) => c.value)).toEqual([cookie]);
      expect(() => openSessionFile(JSON.parse(raw) as SessionFile, keys.privateKey, 'crm-web')).toThrow();
      expect(() => openSessionFile(JSON.parse(raw) as SessionFile, createSessionFileKeys().privateKey, 'portal')).toThrow();
    });

    it('refuses a path that exists before it opens the browser, and keeps the file', async () => {
      const path = join(dir, 'exists.json');
      await writeFile(path, 'old');
      const { exit, text } = await runFile(path, createSessionFileKeys().publicKey);
      expect(exit).toBe(1);
      expect(text.err).toBe(`The file ${path} exists. Give a path of a new file.\n`);
      expect(await readFile(path, 'utf8')).toBe('old');
    });

    it('refuses a public key that is not an X25519 key, and a login URL off the origins', async () => {
      expect((await runFile(join(dir, 'a.json'), 'not-a-key')).text.err).toContain('The public key is not valid.');
      const off = await runFile(join(dir, 'b.json'), createSessionFileKeys().publicKey, ['https://other.test']);
      expect(off.exit).toBe(1);
      expect(off.text.err).toContain('The --login-url must be on one of the origins.');
    });
  });

  /** Runs the command up to the launch, and returns the launch options. By default, the launch fails. */
  async function launchedWith(
    flags: string[],
    launch: (options: LaunchOptions) => Promise<Browser> = () => Promise.reject(new Error('no browser')),
  ): Promise<{ options: LaunchOptions | undefined; err: string; launches: number }> {
    let launches = 0;
    const { text, streams: s } = streams();
    let options: LaunchOptions | undefined;
    const connection: typeof fetch = async () =>
      new Response(JSON.stringify({ name: 'portal', status: 'needs_login', loginUrl: 'https://portal.test/login', origins: ['https://portal.test'], inUse: true }));
    const exit = main(['login', 'portal', '--url', 'https://zelkova.example.test', ...flags], s, {
      fetch: connection,
      launch: (given) => {
        options = given;
        launches += 1;
        return launch(given);
      },
    });
    s.in.write('zbu_abc\n');
    expect(await exit).toBe(1);
    return { options, err: text.err, launches };
  }

  it('launches a headed Chromium of playwright-core with the sandbox and no argument of its own by default', async () => {
    expect((await launchedWith([])).options).toEqual({ headless: false, chromiumSandbox: true });
  });

  it('refuses a launch argument that turns off a part of the Chromium sandbox', async () => {
    for (const arg of ['--no-sandbox', '--disable-setuid-sandbox', '-no-sandbox', '--disable-features=NetworkServiceSandbox', '--single-process']) {
      const { text, streams: s } = streams();
      let launched = false;
      const exit = await main(['login', 'portal', '--url', 'https://z.test', '--channel', 'chrome', '--browser-arg', '--lang=de', '--browser-arg', arg], s, {
        fetch: () => Promise.reject(new Error('no request')),
        launch: () => {
          launched = true;
          return Promise.reject(new Error('no browser'));
        },
      });
      expect(exit).toBe(2);
      expect(launched).toBe(false);
      expect(text.err).toBe(`The command does not start the browser with the argument ${arg}, because the browser must use the Chromium sandbox.\n`);
    }
  });

  it('gives a sandbox error when the browser cannot start with the sandbox, and does not start it without the sandbox', async () => {
    // The start of the message of playwright-core 1.65.1 on Ubuntu 24.04 without an AppArmor profile.
    const failure = new Error('browserType.launch: Target page, context or browser has been closed\nBrowser logs:\nChromium sandboxing failed!\n');
    for (const flags of [[], ['--channel', 'chrome']]) {
      const { options, err, launches } = await launchedWith(flags, () => Promise.reject(failure));
      expect(launches).toBe(1);
      expect(options!.chromiumSandbox).toBe(true);
      expect(err).toContain('The browser cannot start with the Chromium sandbox on this computer, and the command does not start it without the sandbox.');
      expect(err).not.toContain('install chromium');
    }
  });

  it.skipIf(!hasChromium())('starts the Chromium of playwright-core without --no-sandbox, or gives the sandbox error', async () => {
    // A computer without a usable sandbox, for example Ubuntu 23.10 and later, gives the
    // error. Each other computer starts Chromium with the sandbox.
    let commandLine: string[] | undefined;
    const { err } = await launchedWith([], async (given) => {
      const browser = await chromium.launch({ ...given, headless: true, channel: 'chromium' });
      try {
        const page = await browser.newPage();
        await page.goto('chrome://version');
        commandLine = (await page.textContent('#command_line'))!.split(' ');
      } finally {
        await browser.close();
      }
      throw new Error('stop after the check');
    });
    if (commandLine === undefined) expect(err).toContain('The browser cannot start with the Chromium sandbox on this computer');
    else expect(commandLine).not.toContain('--no-sandbox');
  });

  it('gives the channel, the executable path and each launch argument of the flags to the launch', async () => {
    const chrome = await launchedWith(['--channel', 'chrome', '--browser-arg', '--lang=de', '--browser-arg', '--window-size=800,600']);
    expect(chrome.options).toEqual({ headless: false, chromiumSandbox: true, channel: 'chrome', args: ['--lang=de', '--window-size=800,600'] });
    expect(chrome.err).toContain('The command cannot start the browser of --channel or --executable-path.');
    expect(chrome.err).not.toContain('install chromium');
    expect((await launchedWith(['--executable-path', '/opt/chrome/chrome'])).options).toEqual({ headless: false, chromiumSandbox: true, executablePath: '/opt/chrome/chrome' });
  });

  it('turns off DBSC with --no-device-bound-sessions, and merges each --disable-features list into one switch', async () => {
    const off = (await launchedWith(['--no-device-bound-sessions'])).options!;
    expect(off.args).toHaveLength(1);
    expect(off.args![0]).toMatch(/^--disable-features=.*HttpsUpgrades.*,EnableBoundSessionCredentials,DeviceBoundSessions$/);

    const merged = (await launchedWith(['--browser-arg', '--disable-features=Foo,Bar', '--no-device-bound-sessions', '--browser-arg', '--lang=de', '--browser-arg', '--disable-features=Baz'])).options!;
    expect(merged.args).toHaveLength(2);
    expect(merged.args![0]).toBe('--lang=de');
    expect(merged.args![1]!.slice('--disable-features='.length).split(',')).toEqual(
      expect.arrayContaining([...DEVICE_BOUND_SESSION_FEATURES, 'Foo', 'Bar', 'Baz', 'HttpsUpgrades']),
    );

    const enabled = (await launchedWith(['--browser-arg', '--enable-features=Qux'])).options!;
    expect(enabled.args).toEqual(['--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies,Qux']);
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

// Chromium uses only the last `--disable-features` switch. The merged switch must keep
// each feature that playwright-core turns off.
describe.skipIf(!hasChromium())('zelkova-browser login: the launch of Chromium', () => {
  async function lastFeatures(options: LaunchOptions, switchName: '--disable-features=' | '--enable-features='): Promise<string[]> {
    // The headless shell has no chrome://version page, so the test uses the full Chromium.
    // This test checks only the features. A computer without a usable sandbox, for
    // example Ubuntu 23.10 and later, cannot start Chromium with the sandbox.
    const browser = await chromium.launch({ ...options, channel: 'chromium', headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      await page.goto('chrome://version');
      const switches = (await page.textContent('#command_line'))!.split(' ').filter((arg) => arg.startsWith(switchName));
      return switches.at(-1)!.slice(switchName.length).split(',');
    } finally {
      await browser.close();
    }
  }

  it('keeps the features of playwright-core, and turns off DBSC and the features of the person', async () => {
    const disabled = await lastFeatures({}, '--disable-features=');
    const enabled = await lastFeatures({}, '--enable-features=');
    expect(disabled.length).toBeGreaterThan(0);
    expect(enabled.length).toBeGreaterThan(0);
    const browserArgs = ['--disable-features=Foo', '--enable-features=Qux'];
    const options = launchOptions({ connection: 'portal', url: 'https://z.test', proxy: false, browserArgs, deviceBoundSessions: false });
    expect(await lastFeatures(options, '--disable-features=')).toEqual(expect.arrayContaining([...disabled, ...DEVICE_BOUND_SESSION_FEATURES, 'Foo']));
    expect(await lastFeatures(options, '--enable-features=')).toEqual(expect.arrayContaining([...enabled, 'Qux']));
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
  async function run(
    code: string,
    login: (page: Page) => Promise<void>,
    options: Pick<LoginOptions, 'fetch'> = {},
    proxy: { url?: string; flag?: boolean; signIn?: (page: Page) => Promise<void> } = {},
  ) {
    const input = new PassThrough();
    const text = { out: '', err: '' };
    let browser: Browser | null = null;
    let prompts = 0;
    const err = (t: string): void => {
      text.err += t;
      if (t.startsWith('Paste the upload code')) input.write(`${code}\n`);
      if (t.startsWith('Sign in to the identity proxy')) {
        const page = browser!.contexts()[0]!.pages()[0]!;
        void proxy.signIn!(page).then(() => input.write('\n'));
      } else if (t.includes('press Enter here') || t.includes('Press Enter to send')) {
        prompts += 1;
        const page = browser!.contexts().at(-1)!.pages()[0]!;
        void login(page).then(() => input.write('\n'));
      }
    };
    const args = ['login', 'portal', '--url', proxy.url ?? instance.url, ...(proxy.flag === true ? ['--identity-proxy'] : [])];
    const exit = await main(args, { out: (t) => (text.out += t), err, in: input }, {
      launch: async () => (browser = await chromium.launch({ headless: true })),
      ...options,
    });
    return { exit, text, prompts, browser: browser as Browser | null };
  }

  it('a scripted login sends the session, the status is active, and the admin entry names the creator of the code', async () => {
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

  it('a session that fails the check is invalid_input, and the stored session and the status stay', async () => {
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

  it('passes an identity proxy with --identity-proxy, and keeps the proxy cookie out of the session', async () => {
    const proxy = await startProxy(instance.url);
    try {
      // Without the flag, the proxy refuses the command, and the command opens no browser.
      const refused = await run(await newCode(), async () => {}, {}, { url: proxy.origin });
      expect(refused.exit).toBe(1);
      expect(refused.text.err).toContain('run the command with --identity-proxy');
      expect(refused.browser).toBeNull();
      expect(proxy.forwarded).toBe(0);

      // With the flag and no proxy sign-in, the error asks for the sign-in, not for the flag.
      const early = await run(await newCode(), async () => {}, {}, { url: proxy.origin, flag: true, signIn: async () => {} });
      expect(early.exit).toBe(1);
      expect(early.text.err).toContain('The identity proxy refused the request. Sign in to the proxy in the browser window before you press Enter');
      expect(proxy.forwarded).toBe(0);

      const code = await newCode();
      const result = await run(code, (page) => page.goto(`${site.origin}/sign-in`).then(() => {}), {}, {
        url: proxy.origin,
        flag: true,
        signIn: (page) => page.goto(`${proxy.origin}/__proxy/sign-in`).then(() => {}),
      });
      expect(result.exit).toBe(0);
      expect(result.text.out).toBe('The status of portal is active.\n');
      // The GET and the PUT went through the proxy.
      expect(proxy.forwarded).toBe(2);
      // The site and the proxy share the host 127.0.0.1. The session holds only the cookie of the site.
      const { state } = await modules().browser.sessions.read('portal');
      expect(state?.cookies.map((cookie) => `${cookie['name']}=${cookie['value']}`)).toEqual([`sid=${site.lastCookie}`]);
      expect(`${result.text.out}${result.text.err}`).not.toContain(proxy.token);
    } finally {
      await proxy.close();
    }
  });

  it('the session file mode writes a file that the upload of the console saves, with no request of the command (#887)', async () => {
    await modules().access.scope(() => modules().browser.connections.logOut(owner, 'portal'));
    const key = await modules().access.scope(() => modules().browser.connections.createSessionFileKey(owner, 'portal'));
    const path = join(dir, 'portal-session.json');
    const input = new PassThrough();
    const text = { out: '', err: '' };
    let browser: Browser | null = null;
    const err = (t: string): void => {
      text.err += t;
      if (t.includes('press Enter here')) {
        const page = browser!.contexts().at(-1)!.pages()[0]!;
        void page.goto(`${site.origin}/sign-in`).then(() => input.write('\n'));
      }
    };
    const args = ['login', 'portal', '--url', instance.url, '--session-file', path, '--public-key', key.publicKey, '--login-url', `${site.origin}/login`, '--origin', site.origin];
    const exit = await main(args, { out: (t) => (text.out += t), err, in: input }, {
      launch: async () => (browser = await chromium.launch({ headless: true })),
      fetch: () => Promise.reject(new Error('The file mode sent a request.')),
    });
    expect(text.err).not.toContain('failed');
    expect(exit).toBe(0);
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(site.lastCookie!);

    const saved = await modules().access.scope(() => modules().browser.connections.uploadSessionFile(owner, 'portal', JSON.parse(raw)));
    expect(saved.status).toBe('active');
    const { state } = await modules().browser.sessions.read('portal');
    expect(state?.cookies.map((cookie) => cookie['value'])).toEqual([site.lastCookie]);
    await modules().logger.flush();
    const logs = await modules().access.scope(() => modules().logger.query(owner, { limit: 200 }));
    expect(logs.items.find((item) => item.meta?.['via'] === 'session-file')).toMatchObject({ kind: 'admin', accountId: owner.accountId, meta: { action: 'browser.session-saved', target: 'portal' } });
    expect(JSON.stringify(logs.items)).not.toContain(site.lastCookie!);
  });

  describe('with --cdp-url, a browser that the person started (#896)', () => {
    /** The browser of the person: a plain Chromium process with a debugging port. */
    let person: ChildProcess;
    let address: string;
    let profile: string;
    /** A second origin of the same server. The connection does not allow it. */
    let other: string;

    beforeAll(async () => {
      other = site.origin.replace('127.0.0.1', 'localhost');
      profile = await mkdtemp(join(tmpdir(), 'zelkova-person-chrome-'));
      // The test runs where AppArmor can block the sandbox, as the other tests of this file.
      person = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const port = await new Promise<string>((resolve, reject) => {
        let text = '';
        person.stderr!.on('data', (chunk: Buffer) => {
          text += chunk.toString();
          const found = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(text);
          if (found !== null) resolve(found[1]!);
        });
        person.once('exit', () => reject(new Error(`Chromium stopped: ${text}`)));
      });
      address = `http://127.0.0.1:${port}`;
      // The person has a session of their own in the default context.
      await withPerson((browser) => browser.contexts()[0]!.addCookies([{ name: 'own', value: 'person-cookie', url: site.origin }]));
    }, 60_000);

    afterAll(async () => {
      // Chromium writes to the profile until it exits, and a helper process can write a moment after that.
      if (person !== undefined && person.exitCode === null) await new Promise((resolve) => person.once('exit', resolve).kill());
      if (profile !== undefined) await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    /** Connects a separate client to the browser of the person, as the person sees it. */
    async function withPerson<T>(use: (browser: Browser) => Promise<T>): Promise<T> {
      const browser = await chromium.connectOverCDP(address);
      try {
        return await use(browser);
      } finally {
        await browser.close();
      }
    }

    /**
     * Runs the command with `--cdp-url`. At the prompt of the login, the person signs in on
     * the page of the command, and stores a value on the site and on a different origin.
     */
    async function runWithCdp(flags: string[], code = '') {
      const input = new PassThrough();
      const text = { out: '', err: '' };
      const err = (t: string): void => {
        text.err += t;
        if (t.startsWith('Paste the upload code')) input.write(`${code}\n`);
        if (t.includes('press Enter here')) {
          void withPerson(async (browser) => {
            const page = browser.contexts().flatMap((context) => context.pages()).find((p) => p.url().startsWith(site.origin))!;
            await page.goto(`${site.origin}/sign-in`);
            await page.evaluate(() => localStorage.setItem('kept', 'site'));
            await page.goto(`${other}/account`);
            await page.evaluate("document.cookie = 'tracker=other; path=/'; localStorage.setItem('dropped', 'other')");
          }).then(() => input.write('\n'));
        }
      };
      const exit = await main(['login', 'portal', '--url', instance.url, '--cdp-url', address, ...flags], { out: (t) => (text.out += t), err, in: input }, {
        launch: () => Promise.reject(new Error('The command started a browser.')),
      });
      return { exit, text };
    }

    /** The stored session holds only the allowed origin, and the browser of the person stays as it was. */
    async function expectOnlyTheSite(): Promise<void> {
      const { state } = await modules().browser.sessions.read('portal');
      expect(state?.cookies.map((cookie) => `${cookie['name']}=${cookie['value']}`)).toEqual([`sid=${site.lastCookie}`]);
      expect(state?.origins.map((origin) => origin['origin'])).toEqual([site.origin]);
      expect(JSON.stringify(state)).not.toContain('person-cookie');
      expect(JSON.stringify(state)).not.toContain('other');

      expect(person.exitCode).toBeNull();
      await withPerson(async (browser) => {
        expect(browser.contexts()).toHaveLength(1);
        const [context] = browser.contexts();
        // The command closed only its own pages. The page and the cookie of the person stay.
        expect(context!.pages().map((page) => page.url())).toEqual(['about:blank']);
        expect((await context!.cookies()).map((cookie) => `${cookie.name}=${cookie.value}`)).toEqual(['own=person-cookie']);
      });
    }

    it('the upload code mode sends the session of the allowed origins, and leaves the browser open', async () => {
      const { exit, text } = await runWithCdp([], await newCode());
      expect(text.err).not.toContain('failed');
      expect(exit).toBe(0);
      expect(text.out).toBe('The status of portal is active.\n');
      await expectOnlyTheSite();
    });

    it('the session file mode writes the session of the allowed origins, and leaves the browser open', async () => {
      await modules().access.scope(() => modules().browser.connections.logOut(owner, 'portal'));
      const key = await modules().access.scope(() => modules().browser.connections.createSessionFileKey(owner, 'portal'));
      const path = join(dir, 'portal-cdp-session.json');
      const { exit, text } = await runWithCdp(['--session-file', path, '--public-key', key.publicKey, '--login-url', `${site.origin}/login`, '--origin', site.origin]);
      expect(text.err).not.toContain('failed');
      expect(exit).toBe(0);
      const saved = await modules().access.scope(async () => modules().browser.connections.uploadSessionFile(owner, 'portal', JSON.parse(await readFile(path, 'utf8'))));
      expect(saved.status).toBe('active');
      await expectOnlyTheSite();
    });

    it('gives an error with the steps when no browser listens at the address', async () => {
      const closed = await freePort();
      const err = { text: '' };
      const args = ['login', 'portal', '--url', instance.url, '--cdp-url', `http://127.0.0.1:${closed}`, '--session-file', join(dir, 'none.json'), '--public-key', createSessionFileKeys().publicKey, '--login-url', `${site.origin}/login`, '--origin', site.origin];
      expect(await main(args, { out: () => {}, err: (t) => (err.text += t), in: new PassThrough() })).toBe(1);
      expect(err.text).toBe(
        `The command cannot connect to the browser at http://127.0.0.1:${closed}/. Start Chrome with --remote-debugging-port and a new, empty --user-data-dir. Then run the command again.\n`,
      );
    });
  });
});

/**
 * A fake identity proxy on 127.0.0.1 in front of `target`. It passes on only a request
 * with its cookie. It sends each other request to its login page. The page
 * `/__proxy/sign-in` sets the cookie, as a sign-in does.
 */
async function startProxy(target: string) {
  const token = randomBytes(8).toString('hex');
  const proxy = { origin: '', token, forwarded: 0, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://proxy').pathname;
    if (path === '/__proxy/sign-in') {
      res.writeHead(302, { location: '/__proxy/signed-in', 'set-cookie': `proxy_auth=${token}; Path=/; HttpOnly; SameSite=Lax` }).end();
      return;
    }
    if (path === '/__proxy/login') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Proxy</title><a href="/__proxy/sign-in">Sign in</a>');
      return;
    }
    if (!(req.headers.cookie ?? '').split(/;\s*/).includes(`proxy_auth=${token}`)) {
      res.writeHead(302, { location: '/__proxy/login' }).end();
      return;
    }
    if (path === '/__proxy/signed-in') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Proxy</title><p>Signed in.</p>');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      proxy.forwarded += 1;
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'zelkova-upload-code']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      void fetch(new URL(req.url ?? '/', target), { method: req.method, headers, ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}) })
        .then(async (reply) => {
          res.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'text/plain' }).end(Buffer.from(await reply.arrayBuffer()));
        })
        .catch(() => res.writeHead(502).end());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return proxy;
}
