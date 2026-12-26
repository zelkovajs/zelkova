import type { BrowserConnectionAdapter, ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';
import { ZelkovaError, isBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import { databaseAdapterConformance } from '@zelkovajs/core/testing/database';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BrowserAdapter, BrowserOperation } from '../src/index.js';
import type { BrowserAdapterConfig, BrowserOperationContext } from '../src/index.js';
import { useWorker } from '../src/worker.js';
import type { WorkerUse } from '../src/worker.js';
import { memoryPort } from './support/port.js';
import type { MemoryPort } from './support/port.js';
import { fileBytes, startCounter, startSite } from './support/site.js';
import type { FakeSite } from './support/site.js';
import { freePort, hasChromium, startLocalWorker } from './support/worker.js';
import type { LocalWorker } from './support/worker.js';

// The tests of the browser adapter. Each test
// runs the adapter on a local browser worker against a fake site on 127.0.0.1. A port
// in memory has the rules of the port of the core.

/** The origin of the site that the adapter reaches. A test can change it. */
let portal = 'http://127.0.0.1:9';
/** The number of operation scripts that started. */
let started = 0;

@BrowserAdapter({ kind: 'test-portal' })
class PortalAdapter {
  declare static configure: (config: BrowserAdapterConfig) => ConfiguredAdapter;

  // The session check: cheap, and it opens one page.
  async isLoggedIn(page: Page): Promise<boolean> {
    await page.goto(`${portal}/account`);
    return (await page.locator('#logout').count()) > 0;
  }

  @BrowserOperation({ input: z.object({}), output: z.object({ rows: z.number() }), effect: 'read' })
  async orders(page: Page): Promise<{ rows: number }> {
    started += 1;
    await page.goto(`${portal}/orders`);
    await page.locator('table#orders').waitFor({ timeout: 2_000 });
    return { rows: await page.locator('table#orders tr').count() };
  }

  @BrowserOperation({ input: z.object({ size: z.number().int() }), effect: 'read' })
  async report(page: Page, { size }: { size: number }, ctx: BrowserOperationContext) {
    await page.goto(`${portal}/download?size=${size}`);
    const file = await ctx.download(() => page.click('#download'));
    // The tool that calls the operation writes the bytes to a file context.
    return { bytes: Buffer.from(file.body).toString('base64'), contentType: file.contentType, fileName: file.fileName };
  }
}

/** When true, the session check of MoreAdapter waits 3 seconds and catches its own errors. */
let slowCheck = false;

/** More operations for the tests of the contexts, the errors and the conformance suite. */
@BrowserAdapter({ kind: 'test-portal-more' })
class MoreAdapter {
  async isLoggedIn(page: Page): Promise<boolean> {
    if (slowCheck) {
      try {
        await page.locator('#never').waitFor({ timeout: 3_000 });
        return true;
      } catch {
        return false;
      }
    }
    await page.goto(`${portal}/account`);
    return (await page.locator('#logout').count()) > 0;
  }

  @BrowserOperation({ input: z.object({ ms: z.number() }), effect: 'read' })
  async wait(page: Page, { ms }: { ms: number }) {
    started += 1;
    const contexts = page.context().browser()?.contexts().length ?? 0;
    await page.waitForTimeout(ms);
    return { contexts };
  }

  @BrowserOperation({ input: z.object({}), effect: 'read' })
  async fail(): Promise<never> {
    started += 1;
    throw new Error('The script failed.');
  }

  @BrowserOperation({ input: z.object({ size: z.number().int(), slow: z.boolean().optional() }), effect: 'read' })
  async chunked(page: Page, { size, slow }: { size: number; slow?: boolean }, ctx: BrowserOperationContext) {
    await page.goto(`${portal}/download?size=${size}&${slow === true ? 'slow' : 'chunked'}=1`);
    const file = await ctx.download(() => page.click('#download'));
    return { size: file.body.length };
  }

  @BrowserOperation({ input: z.object({ first: z.number().int(), second: z.number().int() }), effect: 'read' })
  async two(page: Page, { first, second }: { first: number; second: number }, ctx: BrowserOperationContext) {
    await page.goto(`${portal}/download-two?first=${first}&second=${second}`);
    const file = await ctx.download(() => page.click('#download'));
    return { size: file.body.length };
  }

  @BrowserOperation({ input: z.object({}), output: z.object({ ok: z.literal(true) }), effect: 'read' })
  async wrongOutput(page: Page) {
    await page.goto(`${portal}/account`);
    return { ok: false };
  }

  @BrowserOperation({ input: z.object({}), effect: 'read' })
  async agent(page: Page) {
    const response = await page.goto(`${portal}/account`);
    return { script: await page.evaluate('navigator.userAgent'), header: (await response!.request().allHeaders())['user-agent'] };
  }

  @BrowserOperation({ input: z.object({}), effect: 'read' })
  async mixed(page: Page) {
    await page.goto(`${portal}/mixed`);
    await page.waitForTimeout(500);
    const redirect = await page.goto(`${portal}/go`);
    return { status: redirect?.status() ?? null, text: await page.textContent('body') };
  }
}

/** The page that the session check of SignInAdapter opens, and its sign-in URLs. */
let checkPath = '/studio';
let signInPatterns: string[] = [];

/** A site that sends a logged-out visitor to its sign-in page (#835). */
@BrowserAdapter({ kind: 'test-portal-sign-in' })
class SignInAdapter {
  get signInUrls(): string[] {
    return signInPatterns;
  }

  // The session check waits for the page, so it fails with an error on each other page.
  async isLoggedIn(page: Page): Promise<boolean> {
    await page.goto(`${portal}${checkPath}`);
    await page.locator('#logout').waitFor({ timeout: 1_000 });
    return true;
  }

  @BrowserOperation({ input: z.object({}), effect: 'read' })
  async studio(page: Page) {
    started += 1;
    await page.goto(`${portal}/orders`);
    await page.goto(`${portal}/studio`);
    await page.locator('#logout').waitFor({ timeout: 1_000 });
    return {};
  }
}

type AdapterType = new (config: BrowserAdapterConfig) => BrowserConnectionAdapter;
const Portal = PortalAdapter as unknown as AdapterType;
const More = MoreAdapter as unknown as AdapterType;
const SignIn = SignInAdapter as unknown as AdapterType;

const MAX_DOWNLOAD = 1024 * 1024;

it('describes the site for the page of the data source, with no user, password or query of the login URL (#949)', () => {
  const made = new Portal({
    connection: 'portal',
    origins: ['https://portal.example.test', 'https://sso.example.test'],
    loginUrl: 'https://user:pass@portal.example.test/login?key=k1',
  });
  expect(made.describe?.()).toEqual({
    source: [
      { name: 'Browser connection', value: 'portal' },
      { name: 'Allowed origins', value: 'https://portal.example.test, https://sso.example.test' },
      { name: 'Login URL', value: 'https://portal.example.test/login' },
    ],
  });
});

describe.skipIf(!hasChromium())('the browser adapter, on a local worker', () => {
  let worker: LocalWorker;
  let site: FakeSite;
  let counter: Awaited<ReturnType<typeof startCounter>>;
  const adapters: BrowserConnectionAdapter[] = [];

  const config = (): BrowserAdapterConfig => ({ connection: 'portal', origins: [site.origin], loginUrl: `${site.origin}/login` });

  /** A new adapter, bound to the port and open. */
  const adapter = async (port: MemoryPort, options: Partial<BrowserAdapterConfig> = {}, type: AdapterType = Portal): Promise<BrowserConnectionAdapter> => {
    const made = new type({ ...config(), ...options });
    made.bind(port, worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
    await made.open(null);
    adapters.push(made);
    return made;
  };

  const call = (made: BrowserConnectionAdapter, operation: string, input: unknown, signal = new AbortController().signal) =>
    made.execute(operation, input, { signal, idempotencyKey: 'test:call' });

  const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ZelkovaError);
    return error as ZelkovaError;
  };

  /** The open contexts of the shared browser of the worker. */
  const openContexts = async (): Promise<number> => {
    const use = useWorker(worker.settings);
    try {
      return (await use.browser()).contexts().length;
    } finally {
      await use.release();
    }
  };

  // This use keeps the shared connection open between the tests, so each test does not
  // start a new browser on the worker.
  let keeper: WorkerUse;

  beforeAll(async () => {
    worker = await startLocalWorker();
    keeper = useWorker(worker.settings);
    await keeper.browser();
    counter = await startCounter();
    site = await startSite(counter.origin);
  }, 90_000);

  afterAll(async () => {
    for (const made of adapters.splice(0)) await made.close();
    await keeper?.release();
    await site?.close();
    await counter?.close();
    await worker?.close();
  }, 60_000);

  beforeEach(async () => {
    portal = site.origin;
    started = 0;
    slowCheck = false;
    checkPath = '/studio';
    signInPatterns = [];
    site.refresh = false;
    site.endOnOrders = false;
    for (const made of adapters.splice(0)) await made.close();
  });

  it('is a browser adapter with the connection of its configuration', async () => {
    const made = await adapter(memoryPort(null), { maxContexts: 2 });
    expect(isBrowserAdapter(PortalAdapter)).toBe(true);
    expect(made.browser).toEqual({ connection: 'portal', origins: [site.origin], loginUrl: `${site.origin}/login`, maxContexts: 2 });
    expect(Object.keys(made.operations()).sort()).toEqual(['orders', 'report']);
    expect(PortalAdapter.configure(config()).adapter).toBe(PortalAdapter);
  });

  it('configure gives the adapter of the application module', () => {
    const adapters = {
      portal: PortalAdapter.configure({
        connection: 'portal',
        origins: ['https://portal.supplier.example'],
        loginUrl: 'https://portal.supplier.example/login',
      }),
    };
    expect(isBrowserAdapter(adapters.portal.adapter)).toBe(true);
    expect(new Portal(adapters.portal.config as BrowserAdapterConfig).browser.maxContexts).toBe(1);
  });

  // The adapter passes the conformance suite of a database adapter.
  databaseAdapterConformance(async () => {
    const made = new More(config());
    made.bind(memoryPort(site.login()), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
    return made;
  }, {
    read: ['wait', { ms: 0 }],
    missing: ['nothing', {}],
    slow: ['wait', { ms: 10_000 }],
    errors: [{ call: ['fail', {}], code: 'internal' }],
    rejectedSession: {
      make: async () => {
        const made = new More(config());
        const ended = site.login();
        made.bind(memoryPort(ended), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
        site.endSessions();
        return made;
      },
      call: ['wait', { ms: 0 }],
    },
  });

  it('sends the user agent of a normal Chrome, with no Headless, in the page and in the request (#758)', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    const { script, header } = (await call(made, 'agent', {})) as { script: string; header: string };
    expect(script).toMatch(/^Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
    expect(header).toBe(script);
  });

  it('an origin that is not on the list gets no request from a redirect, an image or a WebSocket', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    const result = (await call(made, 'mixed', {})) as { status: number; text: string };
    expect(result.status).toBe(403);
    expect(result.text).not.toContain('the other site');
    expect(counter.connections()).toBe(0);
  });

  it('a cookie that the site refreshes is in the stored session, and the version grew by 1', async () => {
    const port = memoryPort(site.login());
    const made = await adapter(port);
    site.refresh = true;
    await expect(call(made, 'orders', {})).resolves.toEqual({ rows: 1 });
    expect(port.version).toBe(2);
    expect(port.session?.cookies.map((cookie) => cookie['value'])).toEqual([site.lastCookie]);
  });

  it('saves a refreshed session also when the result does not match the output schema', async () => {
    const port = memoryPort(site.login());
    const made = await adapter(port, {}, More);
    site.refresh = true;
    // The data context checks the output after the call, so the adapter returns the result.
    await expect(call(made, 'wrongOutput', {})).resolves.toEqual({ ok: false });
    expect(port.version).toBe(2);
    expect(port.session?.cookies.map((cookie) => cookie['value'])).toEqual([site.lastCookie]);
  });

  it('keeps the stored session after a lost version check, and the result stands', async () => {
    const port = memoryPort(site.login());
    const made = await adapter(port);
    site.refresh = true;
    // A login saves a session after the run read its session.
    port.afterRead = () => {
      port.afterRead = null;
      port.version += 1;
    };
    const before = structuredClone(port.session);
    await expect(call(made, 'orders', {})).resolves.toEqual({ rows: 1 });
    expect(port.version).toBe(2);
    expect(port.session).toEqual(before);
  });

  it('a session that the site ended gives credential_rejected, the script never starts, and the status is expired', async () => {
    const port = memoryPort(site.login());
    const made = await adapter(port);
    site.endSessions();
    const error = await failure(call(made, 'orders', {}));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toMatchObject({ reason: 'credential_rejected', connection: 'portal', sessionVersion: 1 });
    expect(started).toBe(0);
    expect(port.status).toBe('expired');
    expect(port.live).toBe(0);
  });

  it('a connection with no session gives credential_rejected with no context, and stays needs-login', async () => {
    const port = memoryPort(null);
    port.version = 3;
    const made = await adapter(port);
    const error = await failure(call(made, 'orders', {}));
    expect(error.details).toMatchObject({ reason: 'credential_rejected', connection: 'portal', sessionVersion: 3 });
    expect(port.status).toBe('needs-login');
    expect(started).toBe(0);
  });

  it('a worker that stops fails the call with connection_failed, and the next call connects again', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    const call1 = failure(call(made, 'wait', { ms: 20_000 }));
    while (started === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await worker.stop();
    const error = await call1;
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.['reason']).toBe('connection_failed');
    try {
      // A call while the worker is down fails the same way.
      expect((await failure(call(made, 'wait', { ms: 0 }))).details?.['reason']).toBe('connection_failed');
    } finally {
      await worker.start();
    }
    await expect(call(made, 'wait', { ms: 0 })).resolves.toEqual({ contexts: 1 });
  }, 60_000);

  it('the worker has no open context after a script error', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    const error = await failure(call(made, 'fail', {}));
    expect(error.code).toBe('internal');
    expect(error.message).not.toContain('The script failed');
    expect(await openContexts()).toBe(0);
  });

  it('the worker has no open context after an abort', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    const controller = new AbortController();
    const pending = call(made, 'wait', { ms: 20_000 }, controller.signal);
    while (started === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect((await failure(pending)).code).toBe('cancelled');
    expect(await openContexts()).toBe(0);
  });

  it('an abort during the session check changes no status', async () => {
    const port = memoryPort(site.login());
    const made = await adapter(port, {}, More);
    slowCheck = true;
    const controller = new AbortController();
    const pending = failure(call(made, 'wait', { ms: 0 }, controller.signal));
    await new Promise((resolve) => setTimeout(resolve, 500));
    controller.abort();
    expect((await pending).code).toBe('cancelled');
    // The check of the closed context ends within its 3 seconds.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(port.status).toBe('active');
  });

  it('a download under browser.maxDownloadBytes gives the same bytes; a larger one fails; the worker holds no file', async () => {
    const made = await adapter(memoryPort(site.login()));
    const small = (await call(made, 'report', { size: 512 * 1024 })) as { bytes: string; contentType: string; fileName: string };
    expect(Buffer.from(small.bytes, 'base64').equals(fileBytes(512 * 1024))).toBe(true);
    expect(small).toMatchObject({ contentType: 'application/pdf', fileName: 'report.pdf' });
    const error = await failure(call(made, 'report', { size: 4 * 1024 * 1024 }));
    expect(error.code).toBe('invalid_input');
    expect(error.details?.['reason']).toBe('download_too_large');
    expect(await worker.downloads()).toEqual([]);
  });

  it('counts the bytes of a download whose reply states no length', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    await expect(call(made, 'chunked', { size: 512 * 1024 })).resolves.toEqual({ size: 512 * 1024 });
    const error = await failure(call(made, 'chunked', { size: 2 * 1024 * 1024 }));
    expect(error.details?.['reason']).toBe('download_too_large');
    expect(await worker.downloads()).toEqual([]);
  });

  it('stops a download with no length on the worker near browser.maxDownloadBytes', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    // Without the stop, the worker gets the whole 12 MiB in about 6 seconds.
    let largest = 0;
    const timer = setInterval(() => {
      void worker.downloadBytes().then((bytes) => (largest = Math.max(largest, bytes)), () => {});
    }, 20);
    try {
      const error = await failure(call(made, 'chunked', { size: 12 * 1024 * 1024, slow: true }));
      expect(error.details?.['reason']).toBe('download_too_large');
    } finally {
      clearInterval(timer);
    }
    // Chromium reports the progress about each 500 ms, so the worker can get about 1 MiB more.
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThan(3 * MAX_DOWNLOAD);
    expect(await worker.downloads()).toEqual([]);
    // The filter proxy closes its connection to the site. Without that, the site sends the rest for about 5 seconds.
    const stopped = Date.now();
    while (site.slowConnections > 0 && Date.now() - stopped < 2_000) await new Promise((done) => setTimeout(done, 20));
    expect(site.slowConnections).toBe(0);
  });

  it('does not stop a small download for the progress of a second, larger download of the same action', async () => {
    const made = await adapter(memoryPort(site.login()), {}, More);
    // The second download goes over the limit about 1 second before the first one ends.
    await expect(call(made, 'two', { first: 512 * 1024, second: 4 * 1024 * 1024 })).resolves.toEqual({ size: 512 * 1024 });
  });

  it('a session that ends while the script runs gives credential_rejected, not internal', async () => {
    const port = memoryPort(site.login());
    const made = await adapter(port);
    site.endOnOrders = true;
    const error = await failure(call(made, 'orders', {}));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toMatchObject({ reason: 'credential_rejected', connection: 'portal' });
    expect(started).toBe(1);
    expect(port.status).toBe('expired');
  });

  it('a site that refuses each connection gives connection_failed, and the status stays active', async () => {
    const dead = `http://127.0.0.1:${await freePort()}`;
    const port = memoryPort(site.login());
    const made = await adapter(port, { origins: [site.origin, dead] });
    portal = dead;
    const error = await failure(call(made, 'orders', {}));
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.['reason']).toBe('connection_failed');
    expect(port.status).toBe('active');
  });

  it('after a log out during a run, the run that passes the check leaves needs-login', async () => {
    const port = memoryPort(site.login());
    port.status = 'expired';
    port.afterRead = () => {
      port.afterRead = null;
      port.logOut();
    };
    const made = await adapter(port);
    await call(made, 'orders', {}).catch(() => {});
    expect(port.status).toBe('needs-login');
  });

  it('a run that passes the check on an expired connection makes it active', async () => {
    const port = memoryPort(site.login());
    port.status = 'expired';
    await call(await adapter(port), 'orders', {});
    expect(port.status).toBe('active');
  });

  it('two runs with a limit of 1 use the connection one after the other, and their contexts never live at the same time', async () => {
    const port = memoryPort(site.login(), 1);
    const made = await adapter(port, {}, More);
    const results = (await Promise.all([call(made, 'wait', { ms: 300 }), call(made, 'wait', { ms: 300 })])) as Array<{ contexts: number }>;
    expect(results).toEqual([{ contexts: 1 }, { contexts: 1 }]);
    expect(port.maxLive).toBe(1);
  });

  it('a wrong worker secret gives connection_failed with the status 401, and no error holds the secret', async () => {
    const made = new Portal(config());
    const wrong = 'ab'.repeat(32);
    made.bind(memoryPort(site.login()), { ...worker.settings, secret: wrong }, { maxDownloadBytes: MAX_DOWNLOAD });
    adapters.push(made);
    const error = await failure(call(made, 'orders', {}));
    expect(error.details).toMatchObject({ reason: 'connection_failed', status: 401 });
    expect(error.message).toContain('browser.workerUrl');
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(wrong);
  });

  it('the driver checks a session, and gives the filtered state only when the check passes', async () => {
    const made = await adapter(memoryPort(null));
    const driver = made.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
    const good = site.login();
    const checked = await driver.check({ ...good, cookies: [...good.cookies, { ...good.cookies[0]!, domain: 'tracker.test' }] });
    expect(checked?.cookies.map((cookie) => cookie['domain'])).toEqual(['127.0.0.1']);
    site.endSessions();
    expect(await driver.check(good)).toBeNull();
    expect(await driver.check(null)).toBeNull();
    expect(await openContexts()).toBe(0);
  });

  it('the driver opens a login view at the loginUrl with a screencast, and closes its context', async () => {
    const made = await adapter(memoryPort(null));
    const driver = made.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
    const view = await driver.openLoginView(null, { width: 640, height: 480 });
    try {
      const frame = new Promise<{ data: string }>((resolve) => view.onFrame(resolve));
      await view.send('Page.startScreencast', { format: 'jpeg', quality: 70 });
      expect((await frame).data.length).toBeGreaterThan(0);
      expect(await view.loggedIn()).toBeNull();
    } finally {
      await view.close();
    }
    expect(await openContexts()).toBe(0);
  });

  describe('a popup of the login view (#884)', () => {
    /** Opens a login view at /opener with a screencast. */
    const openView = async (to: string) => {
      const made = await adapter(memoryPort(null), { loginUrl: `${site.origin}/opener?to=${encodeURIComponent(to)}` });
      const driver = made.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
      const view = await driver.openLoginView(null, { width: 640, height: 480 });
      let frames = 0;
      let last = '';
      view.onFrame((frame) => {
        frames += 1;
        last = frame.data;
        void view.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
      });
      await view.send('Page.startScreencast', { format: 'jpeg', quality: 70 });
      await expect.poll(() => frames).toBeGreaterThan(0);
      /** Runs a script on the relayed page, as a click of the person. */
      const run = async (expression: string): Promise<unknown> =>
        ((await view.send('Runtime.evaluate', { expression, userGesture: true, returnByValue: true })) as { result: { value?: unknown } }).result.value;
      return { view, run, last: () => last };
    };

    it('relays the popup that the page opens, and the page again when the popup closes', async () => {
      const { view, run, last } = await openView('/popup');
      /** The URL that the core reads at each navigation, as the URL bar of the console (#885). */
      const urls: string[] = [];
      view.onNavigate(() => {
        void view.send('Page.getNavigationHistory').then((answer) => {
          const { currentIndex, entries } = answer as { currentIndex: number; entries: Array<{ url: string }> };
          urls.push(new URL(entries[currentIndex]!.url).pathname);
        });
      });
      try {
        const opener = last();
        await run(`document.getElementById('open').click()`);
        await expect.poll(() => run('location.pathname')).toBe('/popup');
        // The screen of the popup replaces the screen of the page, in the viewport of the view.
        await expect.poll(last).not.toBe(opener);
        const popup = last();
        expect(await run('[innerWidth, innerHeight]')).toEqual([640, 480]);
        await expect.poll(() => urls.at(-1)).toBe('/popup');
        await run('window.close()');
        await expect.poll(() => run('location.pathname')).toBe('/opener');
        await expect.poll(last).not.toBe(popup);
        // The opener does not navigate, so only the change of the relayed page gives its URL again.
        await expect.poll(() => urls.at(-1)).toBe('/opener');
      } finally {
        await view.close();
      }
      expect(await openContexts()).toBe(0);
    });

    it('a popup at an origin that is not on the list gets no reply from that origin', async () => {
      const { view, run } = await openView(`${counter.origin}/`);
      try {
        await run(`document.getElementById('open').click()`);
        await expect.poll(() => run('location.href')).toBe(`${counter.origin}/`);
        expect(await run('document.body.textContent')).not.toContain('the other site');
        expect(counter.connections()).toBe(0);
      } finally {
        await view.close();
      }
    });
  });

  it('closes the idle worker connection after an operation, and an open login view keeps it open (#806)', async () => {
    const made = new Portal(config());
    const driver = made.bind(memoryPort(site.login()), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD, workerIdleTimeoutMs: 300 });
    adapters.push(made);
    const shared = (): Promise<unknown> => keeper.browser();
    await call(made, 'orders', {});
    const first = await shared();
    await new Promise((done) => setTimeout(done, 600));
    expect(await shared()).not.toBe(first);
    const view = await driver.openLoginView(null, { width: 640, height: 480 });
    const second = await shared();
    try {
      await new Promise((done) => setTimeout(done, 600));
      expect(await shared()).toBe(second);
      expect(await view.loggedIn()).toBeNull();
    } finally {
      await view.close();
    }
    await new Promise((done) => setTimeout(done, 600));
    expect(await shared()).not.toBe(second);
    // The next operation connects again.
    expect(await call(made, 'orders', {})).toEqual({ rows: 1 });
    // A call of the keeper, which has no idle time, stops the idle timer before the next test.
    keeper.hold().end();
  });

  describe('a redirect to a sign-in page (#835)', () => {
    const driverOf = async (): Promise<ReturnType<BrowserConnectionAdapter['bind']>> => {
      const made = await adapter(memoryPort(null), { origins: [site.origin, counter.origin] }, SignIn);
      return made.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
    };

    it('the check reports logged out, not an error, at a sign-in URL', async () => {
      signInPatterns = [`${site.origin}/v3/signin/`];
      const driver = await driverOf();
      const good = site.login();
      expect(await driver.check(good)).not.toBeNull();
      site.endSessions();
      expect(await driver.check(good)).toBeNull();
      expect(await openContexts()).toBe(0);
    });

    it('a check without sign-in URLs fails with the error of the script, as before', async () => {
      const driver = await driverOf();
      const good = site.login();
      site.endSessions();
      await expect(driver.check(good)).rejects.toMatchObject({ code: 'timeout' });
    });

    it('a sign-in URL counts also when the filter proxy refuses it', async () => {
      const made = await adapter(memoryPort(null), {}, SignIn);
      const refused = made.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD });
      checkPath = '/go';
      await expect(refused.check(site.login())).rejects.toMatchObject({ code: 'timeout' });
      signInPatterns = [`${counter.origin}/landing`];
      const matched = await adapter(memoryPort(null), {}, SignIn);
      expect(await matched.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD }).check(site.login())).toBeNull();
      // The proxy refuses the tunnel to an https: origin that is not on the list, and the page shows an error.
      const secure = `https://127.0.0.1:${await freePort()}`;
      checkPath = `/go?to=${secure}/v3/signin/`;
      signInPatterns = [`${secure}/v3/signin/`];
      const tunnel = await adapter(memoryPort(null), {}, SignIn);
      expect(await tunnel.bind(memoryPort(null), worker.settings, { maxDownloadBytes: MAX_DOWNLOAD }).check(site.login())).toBeNull();
    });

    it('a sign-in URL in the query or the path of a different page does not match', async () => {
      signInPatterns = ['https://accounts.example/v3/signin/', `${site.origin}/v3/signin/`];
      checkPath = '/account?next=https://accounts.example/v3/signin/&path=/v3/signin/';
      const driver = await driverOf();
      const good = site.login();
      site.endSessions();
      await expect(driver.check(good)).rejects.toMatchObject({ code: 'timeout' });
    });

    it('an operation gives credential_rejected, the script never starts, and the status is expired', async () => {
      signInPatterns = [`${site.origin}/v3/signin/`];
      const port = memoryPort(site.login());
      const made = await adapter(port, {}, SignIn);
      site.endSessions();
      const error = await failure(call(made, 'studio', {}));
      expect(error.details).toMatchObject({ reason: 'credential_rejected', connection: 'portal' });
      expect(started).toBe(0);
      expect(port.status).toBe('expired');
    });

    it('an operation that reaches a sign-in URL gives credential_rejected', async () => {
      signInPatterns = [`${site.origin}/v3/signin/`];
      const port = memoryPort(site.login());
      const made = await adapter(port, {}, SignIn);
      site.endOnOrders = true;
      const error = await failure(call(made, 'studio', {}));
      expect(error.details).toMatchObject({ reason: 'credential_rejected', connection: 'portal' });
      expect(started).toBe(1);
      expect(port.status).toBe('expired');
    });

    it('refuses a sign-in URL that is not an http: or https: URL', () => {
      signInPatterns = ['accounts.example/v3/signin/'];
      expect(() => new SignIn(config())).toThrow(expect.objectContaining({ code: 'invalid_input' }));
      signInPatterns = ['javascript:alert(1)'];
      expect(() => new SignIn(config())).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    });
  });

  it('prints no secret', () => {
    expect(worker.output()).not.toContain(worker.settings.secret);
  });
});
