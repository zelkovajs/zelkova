import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { configureAdapter, createSessionFileKeys, encodeSessionTicket } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserConnectionAdapter, SessionFile, SessionTicket } from '@zelkovajs/adapter-kit/contracts';
import { ZelkovaModule, defineRoles } from '@zelkovajs/core';
import type { AccountId, Caller } from '@zelkovajs/core/contracts';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import { chromium } from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserAdapter } from '../src/index.js';
import type { BrowserAdapterConfig } from '../src/index.js';
import { DEVICE_BOUND_SESSION_FEATURES, browserArgs, defaultSessionFile, findChrome, main } from '../src/login.js';
import type { StartedBrowser } from '../src/login.js';
import { startSite } from './support/site.js';
import type { FakeSite } from './support/site.js';
import { freePort, hasChromium, startLocalWorker } from './support/worker.js';
import type { LocalWorker } from './support/worker.js';

// The tests of the CLI login (#412). Since #913, the command reads one ticket of the console,
// and starts Chrome as a normal process. The command `zelkova-browser login` runs against
// `startTestInstance`, a local browser worker and a fake site on 127.0.0.1. The Chromium of
// playwright-core is the "installed" Chrome, and a scripted login takes the place of the person.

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

/** A valid ticket of a key that the instance did not make. */
const ticketOf = (changes: Partial<SessionTicket> = {}): string =>
  encodeSessionTicket({
    connection: 'portal',
    url: 'https://zelkova.example.test',
    publicKey: createSessionFileKeys().publicKey,
    loginUrl: 'https://portal.test/login',
    origins: ['https://portal.test'],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...changes,
  });

/** A path of a new file. */
const newPath = (): string => join(tmpdir(), `zelkova-no-file-${process.pid}-${Math.random()}.json`);

/** The arguments of the Chromium of playwright-core in a test: no window, and no sandbox, because AppArmor can block it. */
const TEST_BROWSER_ARGS = ['--headless=new', '--no-sandbox'];

describe('zelkova-browser login: the arguments', () => {
  const streams = () => {
    const text = { out: '', err: '' };
    return { text, streams: { out: (t: string) => (text.out += t), err: (t: string) => (text.err += t), in: new PassThrough() } };
  };
  /** Runs the command, and fails the test if the command starts a browser. */
  const runWithout = async (args: string[]) => {
    const { text, streams: s } = streams();
    const exit = await main(args, s, {
      started: () => {
        throw new Error('The command started a browser.');
      },
    });
    return { exit, text };
  };

  it('prints the usage and exits with 2 for wrong arguments', async () => {
    const ticket = ['--ticket', 'zks1_a.b'];
    for (const args of [
      [],
      ['login'],
      ['login', '--ticket'],
      ['logout', ...ticket],
      ['login', 'portal', ...ticket],
      ['login', ...ticket, '--ticket', 'zks1_c.d'],
      ['login', ...ticket, '--browser-arg'],
      ['login', ...ticket, '--no-device-bound-sessions', '--no-device-bound-sessions'],
      ['login', ...ticket, '--session-file', 'a.json', '--session-file', 'b.json'],
      // The flags of the console values are gone (#913).
      ['login', ...ticket, '--url', 'https://z.test'],
      ['login', ...ticket, '--public-key', 'k'],
      ['login', ...ticket, '--origin', 'https://p.test'],
      ['login', ...ticket, '--channel', 'chrome'],
      // With --cdp-url, the command starts no browser, so it refuses each start flag (#896).
      ['login', ...ticket, '--cdp-url', 'http://127.0.0.1:9222', '--executable-path', '/usr/bin/chrome'],
      ['login', ...ticket, '--cdp-url', 'http://127.0.0.1:9222', '--browser-arg', '--lang=de'],
      ['login', ...ticket, '--cdp-url', 'http://127.0.0.1:9222', '--no-device-bound-sessions'],
      ['login', ...ticket, '--cdp-url', 'http://127.0.0.1:9222', '--cdp-url', 'http://127.0.0.1:9223'],
    ]) {
      const { exit, text } = await runWithout(args);
      expect(exit).toBe(2);
      expect(text.err).toContain('Usage: zelkova-browser login --ticket <ticket from the console>');
      expect(text.err).toContain('[--no-device-bound-sessions]');
    }
  });

  it('refuses a bad ticket with a clear message before it starts the browser (#913)', async () => {
    const good = ticketOf();
    for (const [ticket, message] of [
      ['zks9_abc.def', 'The ticket must start with zks1_.'],
      [good.slice(0, -3), 'The ticket is not complete, or it changed.'],
      [good.slice(0, 60), 'The ticket is not complete, or it changed.'],
      [ticketOf({ publicKey: 'not-a-key' }), 'The public key in the ticket is not valid. The key must be 59 base64url characters of an X25519 SPKI key.'],
      [ticketOf({ expiresAt: new Date(Date.now() - 1000).toISOString() }), 'The ticket expired at'],
      [ticketOf({ url: 'http://zelkova.example.test' }), 'The instance URL must use https. Plain http is only for localhost.'],
      [ticketOf({ origins: ['https://other.test'] }), 'The login URL of the ticket must be on one of the origins.'],
    ] as const) {
      const { exit, text } = await runWithout(['login', '--ticket', ticket, '--session-file', newPath()]);
      expect(exit).toBe(1);
      expect(text.err).toContain(message);
    }
  });

  it('refuses a --session-file without .json and a path that exists, before it starts the browser, and keeps the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zelkova-session-file-'));
    try {
      const path = join(dir, 'exists.json');
      await writeFile(path, 'old');
      const exists = await runWithout(['login', '--ticket', ticketOf(), '--session-file', path]);
      expect(exists.exit).toBe(1);
      expect(exists.text.err).toBe(`The file ${path} exists. Give a path of a new file.\n`);
      expect(await readFile(path, 'utf8')).toBe('old');
      const plain = await runWithout(['login', '--ticket', ticketOf(), '--session-file', join(dir, 'portal-session')]);
      expect(plain.exit).toBe(1);
      expect(plain.text.err).toBe('The --session-file must end in .json.\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a --cdp-url off this computer before it opens the browser (#896)', async () => {
    for (const address of ['http://192.168.1.5:9222', 'ws://chrome.example.test:9222/devtools/browser/x', 'https://127.0.0.1:9222', 'not a URL']) {
      const { exit, text } = await runWithout(['login', '--ticket', ticketOf(), '--session-file', newPath(), '--cdp-url', address]);
      expect(exit).toBe(1);
      expect(text.err).toBe('The --cdp-url must be an http or ws address on localhost, 127.0.0.1 or [::1].\n');
    }
  });

  it('refuses a browser argument that turns off a part of the Chromium sandbox', async () => {
    for (const arg of ['--no-sandbox', '--disable-setuid-sandbox', '-no-sandbox', '--disable-features=NetworkServiceSandbox', '--single-process']) {
      const { exit, text } = await runWithout(['login', '--ticket', ticketOf(), '--browser-arg', '--lang=de', '--browser-arg', arg]);
      expect(exit).toBe(2);
      expect(text.err).toBe(`The command does not start the browser with the argument ${arg}, because the browser must use the Chromium sandbox.\n`);
    }
  });

  it.runIf(process.platform === 'linux')('names --executable-path and --cdp-url when it finds no Chrome', async () => {
    const path = process.env['PATH'];
    process.env['PATH'] = '';
    try {
      const { exit, text } = await runWithout(['login', '--ticket', ticketOf(), '--session-file', newPath()]);
      expect(exit).toBe(1);
      expect(text.err).toContain('The command cannot find Google Chrome or Chromium on this computer.');
      expect(text.err).toContain('--executable-path');
      expect(text.err).toContain('--cdp-url');
    } finally {
      process.env['PATH'] = path;
    }
  });

  it.runIf(process.platform !== 'win32')('gives the sandbox error or the stop error when the browser exits before its debugging port opens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zelkova-browser-exit-'));
    try {
      const script = async (name: string, body: string): Promise<string> => {
        const path = join(dir, name);
        await writeFile(path, `#!/bin/sh\n${body}\n`);
        await chmod(path, 0o755);
        return path;
      };
      // The text of Chromium on Ubuntu 24.04 without an AppArmor profile.
      const sandbox = await script('sandbox', "echo '[0101/000000.000000:FATAL:zygote_host_impl_linux.cc(132)] No usable sandbox!' >&2; exit 1");
      const failed = await runWithout(['login', '--ticket', ticketOf(), '--session-file', newPath(), '--executable-path', sandbox]);
      expect(failed.exit).toBe(1);
      expect(failed.text.err).toContain('The browser cannot start with the Chromium sandbox on this computer, and the command does not start it without the sandbox.');
      const other = await script('other', 'exit 3');
      const stopped = await runWithout(['login', '--ticket', ticketOf(), '--session-file', newPath(), '--executable-path', other]);
      expect(stopped.exit).toBe(1);
      expect(stopped.text.err).toBe(`The browser at ${other} stopped before the login. Close each window of it, and run the command again.\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('gives an error when the browser at --executable-path does not start', async () => {
    const { exit, text } = await runWithout(['login', '--ticket', ticketOf(), '--session-file', newPath(), '--executable-path', join(tmpdir(), 'no-such-chrome')]);
    expect(exit).toBe(1);
    expect(text.err).toContain(`The command cannot start the browser at ${join(tmpdir(), 'no-such-chrome')}.`);
  });
});

describe('zelkova-browser login: the browser and the file (#913)', () => {
  it('finds the installed Chrome or Chromium on Linux, macOS and Windows', () => {
    const at = (paths: string[]) => (path: string) => paths.includes(path);
    expect(findChrome('linux', { PATH: '/usr/local/bin:/usr/bin' }, at(['/usr/bin/chromium', '/usr/bin/google-chrome']))).toBe('/usr/bin/google-chrome');
    expect(findChrome('linux', { PATH: '/usr/local/bin:/usr/bin' }, at(['/usr/bin/chromium-browser']))).toBe('/usr/bin/chromium-browser');
    expect(findChrome('darwin', { HOME: '/Users/ada' }, at(['/Users/ada/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']))).toBe(
      '/Users/ada/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    );
    expect(findChrome('darwin', { HOME: '/Users/ada' }, at(['/Applications/Chromium.app/Contents/MacOS/Chromium']))).toBe('/Applications/Chromium.app/Contents/MacOS/Chromium');
    const windows = { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' };
    expect(findChrome('win32', windows, at(['C:\\Users\\ada\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe']))).toBe(
      'C:\\Users\\ada\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    );
    expect(findChrome('linux', { PATH: '/usr/bin' }, at([]))).toBeUndefined();
    expect(findChrome('win32', {}, () => true)).toBeUndefined();
  });

  it.skipIf(!hasChromium() || process.platform !== 'linux')('finds a Chromium in a directory of PATH on this computer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zelkova-path-'));
    try {
      await symlink(chromium.executablePath(), join(dir, 'chromium'));
      await writeFile(join(dir, 'google-chrome'), 'not a program');
      expect(findChrome('linux', { PATH: `${join(dir, 'none')}:${dir}` })).toBe(join(dir, 'chromium'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes the file to the Downloads folder by default, with .json at the end', async () => {
    const home = await mkdtemp(join(tmpdir(), 'zelkova-home-'));
    try {
      const now = new Date('2026-12-23T10:11:12.345Z');
      expect(defaultSessionFile('portal', home, now, '/work')).toBe(join('/work', 'portal-session-20261223-101112.json'));
      await mkdir(join(home, 'Downloads'));
      const path = defaultSessionFile('portal', home, now, '/work');
      expect(path).toBe(join(home, 'Downloads', 'portal-session-20261223-101112.json'));
      expect(path.endsWith('.json')).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('starts the browser with a new profile, a debugging port and the arguments of the person', () => {
    expect(browserArgs({ browserArgs: [], deviceBoundSessions: true }, '/tmp/p')).toEqual([
      '--user-data-dir=/tmp/p',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--password-store=basic',
      '--use-mock-keychain',
      'about:blank',
    ]);
    const args = browserArgs({ browserArgs: ['--disable-features=Foo,Bar', '--lang=de', '--disable-features=Baz'], deviceBoundSessions: false }, '/tmp/p', ['--headless=new']);
    expect(args.slice(6, -1)).toEqual(['--headless=new', '--lang=de', `--disable-features=Foo,Bar,Baz,${DEVICE_BOUND_SESSION_FEATURES.join(',')}`]);
    expect(args.join(' ')).not.toContain('sandbox');
    expect(browserArgs({ browserArgs: ['--disable-features=Foo'], deviceBoundSessions: true }, '/tmp/p')).toContain('--disable-features=Foo');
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
  const status = async (): Promise<string> => (await modules().access.scope(() => modules().browser.connections.get(owner, 'portal'))).status;
  let files = 0;
  /** A new ticket of the instance, as the console API gives it, and a new path in the test directory. */
  const ticketFlags = async (): Promise<{ path: string; flags: string[] }> => {
    const path = join(dir, `portal-session-${(files += 1)}.json`);
    const issued = await modules().access.scope(() => modules().browser.connections.createSessionFileKey(owner, 'portal'));
    return { path, flags: ['--ticket', issued.ticket, '--session-file', path] };
  };
  /** Uploads the file as the console does. */
  const uploadFile = async (path: string) =>
    modules().access.scope(async () => modules().browser.connections.uploadSessionFile(owner, 'portal', JSON.parse(await readFile(path, 'utf8'))));
  /** True when a browser answers at the debugging address. */
  const answers = (cdpUrl: string): Promise<boolean> =>
    fetch(`${cdpUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '')}/json/version`).then(
      () => true,
      () => false,
    );

  /**
   * Runs the command with the Chromium of playwright-core as the installed Chrome. When the
   * command asks for Enter, `login` runs on the page of the command, and the test presses Enter.
   * With `end`, the input ends at the first prompt. With `SIGINT`, the command gets the signal there.
   */
  async function run(login: ((page: Page) => Promise<void>) | 'end' | 'SIGINT', extra: string[] = [], signals = new EventEmitter()) {
    const { path, flags } = await ticketFlags();
    const input = new PassThrough();
    const text = { out: '', err: '' };
    let started: StartedBrowser | null = null;
    let prompts = 0;
    const err = (t: string): void => {
      text.err += t;
      if (t.includes('press Enter here')) {
        prompts += 1;
        if (login === 'end') {
          input.end();
          return;
        }
        if (login === 'SIGINT') {
          signals.emit('SIGINT');
          return;
        }
        const page = started!.browser.contexts()[0]!.pages().find((p) => p.url().startsWith(site.origin))!;
        void login(page).then(() => input.write('\n'));
      }
    };
    const exit = await main(['login', ...flags, '--executable-path', chromium.executablePath(), ...extra], { out: (t) => (text.out += t), err, in: input }, {
      testBrowserArgs: TEST_BROWSER_ARGS,
      started: (browser) => (started = browser),
      signals,
    });
    return { exit, text, prompts, path, started: started as StartedBrowser | null };
  }

  /** The command stopped its browser and deleted the profile. */
  async function expectStopped(started: StartedBrowser | null): Promise<void> {
    expect(started).not.toBeNull();
    expect(started!.browser.isConnected()).toBe(false);
    expect(await answers(started!.cdpUrl)).toBe(false);
    await expect(stat(started!.profile)).rejects.toThrow();
  }

  it('writes a file that the upload of the console saves (#887, #913)', async () => {
    expect(await status()).toBe('needs-login');
    let commandLine: string[] = [];
    const result = await run(async (page) => {
      // The browser is a normal process with the profile and the port of the command.
      const version = await page.context().newPage();
      await version.goto('chrome://version');
      commandLine = (await version.textContent('#command_line'))!.split(' ');
      await version.close();
      await page.goto(`${site.origin}/sign-in`);
    }, ['--no-device-bound-sessions', '--browser-arg', '--disable-features=Foo']);
    expect(result.text.err).not.toContain('failed');
    expect(result.exit).toBe(0);
    expect(result.started!.cdpUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
    expect(commandLine).toContain(`--user-data-dir=${result.started!.profile}`);
    expect(commandLine).toContain('--remote-debugging-port=0');
    expect(commandLine).not.toContain('--enable-automation');
    const disabled = commandLine.filter((arg) => arg.startsWith('--disable-features=')).at(-1)!;
    expect(disabled.slice('--disable-features='.length).split(',')).toEqual(expect.arrayContaining(['Foo', ...DEVICE_BOUND_SESSION_FEATURES]));
    await expectStopped(result.started);

    expect(result.text.out).toBe(`The command wrote the encrypted session of portal to ${result.path}. Drop the file into the dialog in the console at ${new URL(instance.url).href}.\n`);
    expect((await stat(result.path)).mode & 0o777).toBe(0o600);
    const raw = await readFile(result.path, 'utf8');
    expect(raw).not.toContain(site.lastCookie!);
    expect((JSON.parse(raw) as SessionFile).connection).toBe('portal');

    const saved = await uploadFile(result.path);
    expect(saved.status).toBe('active');
    const { state } = await modules().browser.sessions.read('portal');
    expect(state?.cookies.map((cookie) => cookie['value'])).toEqual([site.lastCookie]);
    await modules().logger.flush();
    const logs = await modules().access.scope(() => modules().logger.query(owner, { limit: 200 }));
    expect(logs.items.find((item) => item.meta?.['via'] === 'session-file')).toMatchObject({ kind: 'admin', accountId: owner.accountId, meta: { action: 'browser.session-saved', target: 'portal' } });
    expect(`${result.text.out}${result.text.err}${JSON.stringify(logs.items)}`).not.toContain(site.lastCookie!);
  });

  it('an Enter before the login writes nothing, and the command asks again', async () => {
    let logins = 0;
    const result = await run(async (page) => {
      // The first Enter comes before the login.
      if ((logins += 1) === 2) await page.goto(`${site.origin}/sign-in`);
    });
    expect(result.exit).toBe(0);
    expect(result.prompts).toBe(2);
    expect(result.text.err).toContain('The browser holds no session of the site.');
    expect((await uploadFile(result.path)).status).toBe('active');
  });

  it('stops the browser and deletes the profile after a failed sign-in, and writes no file', async () => {
    const result = await run('end');
    expect(result.exit).toBe(1);
    expect(result.text.err).toContain('The standard input ended.');
    await expectStopped(result.started);
    await expect(stat(result.path)).rejects.toThrow();
  });

  it('stops the browser and deletes the profile at Ctrl+C, and then leaves the signals to Node', async () => {
    const signals = new EventEmitter();
    const result = await run('SIGINT', [], signals);
    expect(result.exit).toBe(1);
    expect(result.text.err).toContain('The login stopped.');
    await expectStopped(result.started);
    await expect(stat(result.path)).rejects.toThrow();
    expect(['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => signals.listenerCount(signal))).toEqual([0, 0, 0]);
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
    async function runWithCdp(flags: string[]) {
      const input = new PassThrough();
      const text = { out: '', err: '' };
      const err = (t: string): void => {
        text.err += t;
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
      const exit = await main(['login', ...flags, '--cdp-url', address], { out: (t) => (text.out += t), err, in: input }, {
        started: () => {
          throw new Error('The command started a browser.');
        },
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

    it('writes the session of the allowed origins, and leaves the browser open', async () => {
      await modules().access.scope(() => modules().browser.connections.logOut(owner, 'portal'));
      const { path, flags } = await ticketFlags();
      const { exit, text } = await runWithCdp(flags);
      expect(text.err).not.toContain('failed');
      expect(exit).toBe(0);
      expect((await uploadFile(path)).status).toBe('active');
      await expectOnlyTheSite();
    });

    it('gives an error with the steps when no browser listens at the address', async () => {
      const closed = await freePort();
      const err = { text: '' };
      const { flags } = await ticketFlags();
      const args = ['login', ...flags, '--cdp-url', `http://127.0.0.1:${closed}`];
      expect(await main(args, { out: () => {}, err: (t) => (err.text += t), in: new PassThrough() })).toBe(1);
      expect(err.text).toBe(
        `The command cannot connect to the browser at http://127.0.0.1:${closed}/. Start Chrome with --remote-debugging-port and a new, empty --user-data-dir. Then run the command again.\n`,
      );
    });
  });
});
