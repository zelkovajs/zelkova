import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';

import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';
import { BrowserAdapter, BrowserOperation } from '@zelkovajs/adapter-browser';
import type { BrowserAdapterConfig, BrowserOperationContext } from '@zelkovajs/adapter-browser';
import { startFakeSite, startTestWorker } from '@zelkovajs/adapter-browser/testing';
import type { FakeSite, TestWorker } from '@zelkovajs/adapter-browser/testing';
import { DataContext, DataSource, Operation, Workflow, ZelkovaModule, defineRoles, fromOperation } from '@zelkovajs/core';
import type { DataAdapterClient, WorkflowContext } from '@zelkovajs/core';
import { createTestingModule, fakeContext, startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { useWorker, workerProxy } from '../src/worker.js';
import { freePort, hasChromium } from './support/worker.js';

// The test helpers of `@zelkovajs/adapter-browser/testing` (#418), and acceptance test
// 54 of SPECS.md, section "Browser connections". The guide
// docs/site/guides/testing.md imports the regions of this file.

/** The origin of the fake site. The test sets it after the site starts. */
let portal = '';

// #region adapter
@BrowserAdapter({ kind: 'orders-portal' })
class OrdersPortal {
  declare static configure: (config: BrowserAdapterConfig) => ConfiguredAdapter;

  async isLoggedIn(page: Page): Promise<boolean> {
    await page.goto(`${portal}/`);
    return (await page.locator('#logout').count()) > 0;
  }

  @BrowserOperation({ input: z.object({}), output: z.object({ rows: z.number() }), effect: 'read' })
  async orders(page: Page): Promise<{ rows: number }> {
    await page.goto(`${portal}/orders`);
    return { rows: await page.locator('#orders tr').count() };
  }

  @BrowserOperation({ input: z.object({}), effect: 'read' })
  async report(page: Page, _input: unknown, ctx: BrowserOperationContext) {
    await page.goto(`${portal}/reports`);
    const file = await ctx.download(() => page.click('#report'));
    return { fileName: file.fileName, size: file.body.length };
  }
}
// #endregion adapter

@DataContext('portal')
class PortalContext {
  constructor(@DataSource('portal') private readonly site: DataAdapterClient) {}

  @Operation({ input: z.object({}), permissions: ['portal:read'] })
  orders(input: Record<string, never>) {
    return this.site.execute('orders', input);
  }

  @Operation({ input: z.object({}), permissions: ['portal:read'] })
  report(input: Record<string, never>) {
    return this.site.execute('report', input);
  }
}

@Workflow({ name: 'read-orders', description: 'Reads the orders and the report.', input: z.object({}), version: 1, permissions: ['portal:read'] })
class ReadOrders {
  async run(_input: unknown, ctx: WorkflowContext) {
    const { rows } = (await ctx.step('orders', () => ctx.tools.call('portal_orders', {}))) as { rows: number };
    const report = await ctx.step('report', () => ctx.tools.call('portal_report', {}));
    return { rows, report };
  }
}

const tools = [
  fromOperation('portal.orders', { name: 'portal_orders', description: 'Reads the orders.' }),
  fromOperation('portal.report', { name: 'portal_report', description: 'Downloads the report.' }),
];

// #region fake-site
const REPORT = new TextEncoder().encode('%PDF-1.7 the monthly report');

function fakeSite(): Promise<FakeSite> {
  return startFakeSite({
    pages: {
      '/orders': '<table id="orders"><tr><td>A-1</td></tr><tr><td>A-2</td></tr></table>',
      '/reports': '<a id="report" href="/reports/monthly.pdf">Monthly report</a>',
      '/reports/monthly.pdf': { body: REPORT, fileName: 'monthly.pdf', contentType: 'application/pdf' },
    },
    login: { username: 'ada', password: 'correct horse', code: '123456' },
  });
}
// #endregion fake-site

/** The application module, with the origin of the fake site. */
function appModule(origin: string): object {
  @ZelkovaModule({
    workflows: [ReadOrders],
    tools,
    contexts: [PortalContext],
    roles: defineRoles({ 'portal-user': ['portal:read', 'connections:portal'] }),
    adapters: { portal: OrdersPortal.configure({ connection: 'portal', origins: [origin], loginUrl: `${origin}/login` }) },
  })
  class App {}
  return App;
}

/** The IDs of each process under this process, except `ps` itself. */
function childProcesses(): Set<number> {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .map(([pid, ppid, comm]) => ({ pid: Number(pid), ppid: Number(ppid), comm }));
  const found = new Set<number>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (row.comm === 'ps' || found.has(row.pid) || !(row.ppid === process.pid || found.has(row.ppid))) continue;
      found.add(row.pid);
      grew = true;
    }
  }
  return found;
}

/** True if a TCP connection to the port on 127.0.0.1 succeeds. */
function listens(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

const portOf = (url: string): number => Number(new URL(url).port);

describe('startFakeSite', () => {
  it('logs in with the user name, the password and the one-time code, and refuses wrong values', async () => {
    const site = await fakeSite();
    try {
      const post = (path: string, body: Record<string, string>, cookie = '') =>
        fetch(`${site.origin}${path}`, { method: 'POST', body: new URLSearchParams(body), headers: { cookie }, redirect: 'manual' });
      expect((await fetch(`${site.origin}/orders`, { redirect: 'manual' })).headers.get('location')).toBe('/login');
      expect((await post('/login', { username: 'ada', password: 'wrong' })).status).toBe(401);

      const first = await post('/login', { username: 'ada', password: 'correct horse' });
      expect(first.headers.get('location')).toBe('/login/code');
      const pending = first.headers.get('set-cookie')!.split(';')[0]!;
      expect((await post('/login/code', { code: '000000' }, pending)).status).toBe(401);
      const second = await post('/login/code', { code: '123456' }, pending);
      expect(second.headers.get('location')).toBe('/');
      const session = second.headers.get('set-cookie')!.split(';')[0]!;

      const orders = await fetch(`${site.origin}/orders`, { headers: { cookie: session } });
      expect(await orders.text()).toContain('A-2');
      const file = await fetch(`${site.origin}/reports/monthly.pdf`, { headers: { cookie: session } });
      expect(file.headers.get('content-disposition')).toBe('attachment; filename="monthly.pdf"');
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(REPORT);

      site.endSessions();
      expect((await fetch(`${site.origin}/orders`, { headers: { cookie: session }, redirect: 'manual' })).status).toBe(302);
    } finally {
      await site.close();
    }
    expect(await listens(portOf(site.origin))).toBe(false);
  });
  it('listens on the port of the option, and refuses a port that is in use', async () => {
    const port = await freePort();
    const site = await startFakeSite({ port });
    try {
      expect(site.origin).toBe(`http://127.0.0.1:${port}`);
      expect((await fetch(`${site.origin}/login`)).status).toBe(200);
      await expect(startFakeSite({ port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await site.close();
    }
  });

  it('with refreshCookie, sets a new session cookie on each logged-in reply, and the old cookie stays valid', async () => {
    const site = await startFakeSite({ refreshCookie: true, pages: { '/file': { body: 'x', fileName: 'x.txt' } } });
    try {
      const old = `sid=${String(site.newSession().cookies[0]!['value'])}`;
      const page = await fetch(`${site.origin}/`, { headers: { cookie: old } });
      const fresh = page.headers.get('set-cookie')!.split(';')[0]!;
      expect(fresh).toMatch(/^sid=[0-9a-f]{32}$/);
      expect(fresh).not.toBe(old);
      expect((await fetch(`${site.origin}/file`, { headers: { cookie: fresh } })).headers.get('set-cookie')).toMatch(/^sid=/);
      expect((await fetch(`${site.origin}/`, { headers: { cookie: old }, redirect: 'manual' })).status).toBe(200);
      // A visitor with no session gets no session cookie.
      expect((await fetch(`${site.origin}/`, { redirect: 'manual' })).headers.get('set-cookie')).toBeNull();
    } finally {
      await site.close();
    }
  });
});

describe('a workflow test with fakeContext', () => {
  it('needs no browser and no worker', async () => {
    // #region fake-context
    const testing = await createTestingModule({
      workflows: [ReadOrders],
      tools,
      contexts: {
        portal: fakeContext(PortalContext, {
          orders: async () => ({ rows: 3 }),
          report: async () => ({ fileName: 'monthly.pdf', size: 10 }),
        }),
      },
      caller: { permissions: ['portal:read'] },
    });
    const run = await testing.start('read-orders', {});
    expect(run.result).toEqual({ rows: 3, report: { fileName: 'monthly.pdf', size: 10 } });
    // #endregion fake-context
    await testing.close();
  });
});

describe.skipIf(!hasChromium())('acceptance 54: the fake site, the test worker and a test instance', () => {
  const email = 'ada@example.com';
  const password = 'correct horse battery';
  let before: Set<number>;
  let site: FakeSite;
  let worker: TestWorker;
  let instance: TestInstance;
  let owner: `acc_${string}`;
  let token: string;

  beforeAll(async () => {
    before = childProcesses();
    // #region start
    site = await fakeSite();
    portal = site.origin;
    worker = await startTestWorker();
    instance = await startTestInstance(appModule(site.origin), {
      browserWorker: worker,
      consoleRoot: null,
      env: { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' },
    });
    // #endregion start
    const { account, inviteUrl } = await instance.app.modules()!.identity.createOwner({ email, displayName: 'Ada', appRoles: ['portal-user'] });
    owner = account.id;
    const accepted = await fetch(`${instance.url}/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`, {
      method: 'POST',
      headers: { origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(accepted.status).toBe(200);
    token = (await instance.accessToken({ email, password, resource: 'v1' })).accessToken;
  }, 120_000);

  afterAll(async () => {
    // #region close
    await instance?.close();
    await worker?.close();
    await site?.close();
    // #endregion close
  }, 60_000);

  const api = async (path: string, init: RequestInit = {}): Promise<{ id: string; status: string; result?: unknown; wait?: { name: string } }> => {
    const res = await fetch(`${instance.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    expect(res.ok).toBe(true);
    return (await res.json()) as { id: string; status: string; result?: unknown; wait?: { name: string } };
  };
  const startRun = async () => {
    const { id } = await api('/v1/workflows/read-orders/runs', { method: 'POST', body: JSON.stringify({ input: {} }) });
    return api(`/v1/runs/${id}?wait=30`);
  };
  /** The run after it leaves the status, and after it ends its next execution. */
  const changedRun = async (id: string, status: string) => {
    let run = await api(`/v1/runs/${id}?wait=30&status=${status}`);
    while (run.status === 'running') run = await api(`/v1/runs/${id}?wait=30&status=running`);
    return run;
  };

  /** The open browser contexts on the shared connection of the instance to the worker. */
  const openContexts = async (): Promise<number> => {
    const use = useWorker(worker);
    try {
      return (await use.browser()).contexts().length;
    } finally {
      await use.release();
    }
  };

  it('logs in to the fake site with a script in a browser on the test worker', async () => {
    const use = useWorker(worker);
    try {
      const context = await (await use.browser()).newContext({ proxy: workerProxy([site.origin], worker.secret, worker.proxy) });
      try {
        const page = await context.newPage();
        await page.goto(site.loginUrl);
        await page.fill('#username', 'ada');
        await page.fill('#password', 'correct horse');
        await page.click('#submit');
        await page.fill('#code', '123456');
        await page.click('#submit');
        await page.locator('#logout').waitFor({ timeout: 5_000 });
        const state = await context.storageState();
        expect(state.cookies.map((cookie) => cookie.name)).toContain('sid');
      } finally {
        await context.close();
      }
    } finally {
      await use.release();
    }
  });

  it('refuses a login with no owner, and a login with no seeded state', async () => {
    await expect(instance.browser.completeLogin('portal')).rejects.toMatchObject({ code: 'invalid_input', details: { field: 'as' } });
    await expect(instance.browser.completeLogin('portal', { as: owner })).rejects.toMatchObject({ code: 'invalid_input', details: { field: 'state' } });
  });

  it('runs the operations of a workflow on the worker, and closes each context', async () => {
    // #region seed
    await instance.browser.seed('portal', { owner, state: site.newSession() });
    // #endregion seed
    const run = await startRun();
    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ rows: 2, report: { fileName: 'monthly.pdf', size: REPORT.length } });
    expect(await openContexts()).toBe(0);
    // The worker, its run-server and Chromium run under this process until the close.
    expect([...childProcesses()].some((pid) => !before.has(pid))).toBe(true);
  });

  it('waits after expireSession, and continues after completeLogin', async () => {
    await instance.browser.seed('portal', { owner, state: site.newSession() });
    // #region relogin
    await instance.browser.expireSession('portal');
    const waiting = await startRun();
    expect(waiting.status).toBe('waiting');
    expect(waiting.wait?.name).toMatch(/^relogin:portal:/);

    await instance.browser.completeLogin('portal');
    const done = await changedRun(waiting.id, 'waiting');
    expect(done.status).toBe('succeeded');
    // #endregion relogin
    expect(await openContexts()).toBe(0);
  });

  it('waits after the site ends each session, and continues after a login with a new session', async () => {
    await instance.browser.seed('portal', { owner, state: site.newSession() });
    site.endSessions();
    const waiting = await startRun();
    expect(waiting.status).toBe('waiting');
    await instance.browser.completeLogin('portal', { state: site.newSession() });
    expect((await changedRun(waiting.id, 'waiting')).status).toBe('succeeded');
  });

  it('refuses a seed with an owner that is not an active person, and a login on an unknown connection', async () => {
    await expect(instance.browser.seed('portal', { owner: 'acc_missing', state: site.newSession() })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(instance.browser.completeLogin('nothing')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('leaves no process and no open port after close', async () => {
    const ports = [portOf(worker.url), portOf(worker.proxy), portOf(site.origin), portOf(instance.url)];
    await instance.close();
    await worker.close();
    await site.close();
    for (const port of ports) expect(await listens(port)).toBe(false);
    await expect.poll(() => [...childProcesses()].filter((pid) => !before.has(pid)), { timeout: 10_000 }).toEqual([]);
  }, 60_000);
});
