import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';
import { BrowserAdapter, BrowserOperation } from '@zelkovajs/adapter-browser';
import type { BrowserAdapterConfig } from '@zelkovajs/adapter-browser';
import { startFakeSite, startTestWorker } from '@zelkovajs/adapter-browser/testing';
import type { FakeSite, TestWorker } from '@zelkovajs/adapter-browser/testing';
import { DataContext, DataSource, Operation, Workflow, ZelkovaModule, defineRoles, fromOperation } from '@zelkovajs/core';
import type { DataAdapterClient, WorkflowContext } from '@zelkovajs/core';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { useWorker } from '../src/worker.js';
import { hasChromium } from './support/worker.js';

// The login view (#417), on the test worker and the fake site of #418: the login, a link to a different origin,
// and a cancel. The test plays the console: it sends the keys of the person through the
// login view WebSocket, as the page /connections/<name>/login does. The console browser
// tests in packages/core check that page.

/** The origin of the fake site. The test sets it after the site starts. */
let portal = '';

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
}

/** A site whose session check never passes, so its login view stays open until a cancel. */
@BrowserAdapter({ kind: 'never-logged-in' })
class NeverLoggedIn {
  declare static configure: (config: BrowserAdapterConfig) => ConfiguredAdapter;

  async isLoggedIn(): Promise<boolean> {
    return false;
  }
}

@DataContext('portal')
class PortalContext {
  constructor(@DataSource('portal') private readonly site: DataAdapterClient) {}

  @Operation({ input: z.object({}), permissions: ['portal:read'] })
  orders(input: Record<string, never>) {
    return this.site.execute('orders', input);
  }
}

@Workflow({ name: 'read-orders', description: 'Reads the orders.', input: z.object({}), version: 1, permissions: ['portal:read'] })
class ReadOrders {
  async run(_input: unknown, ctx: WorkflowContext) {
    return ctx.step('orders', () => ctx.tools.call('portal_orders', {}));
  }
}

function appModule(origin: string): object {
  @ZelkovaModule({
    workflows: [ReadOrders],
    tools: [fromOperation('portal.orders', { name: 'portal_orders', description: 'Reads the orders.' })],
    contexts: [PortalContext],
    roles: defineRoles({ 'portal-user': ['portal:read', 'connections:portal', 'connections:links'] }),
    adapters: {
      portal: OrdersPortal.configure({ connection: 'portal', origins: [origin], loginUrl: `${origin}/login` }),
      links: NeverLoggedIn.configure({ connection: 'links', origins: [origin], loginUrl: `${origin}/login` }),
    },
  })
  class App {}
  return App;
}

/** The text messages and the frames of one login view WebSocket. */
interface View {
  ws: WebSocket;
  messages: Array<{ type: string; [key: string]: unknown }>;
  frames: number;
  closed: Promise<void>;
  /** Sends one key, as the view sends a keydown in its textarea. */
  key(key: string, keyCode: number, text?: string): void;
  /** Types each character as one key. */
  type(text: string): void;
}

describe.skipIf(!hasChromium())('the login view on the test worker and the fake site', () => {
  const email = 'ada@example.com';
  const password = 'correct horse battery';
  let site: FakeSite;
  let elsewhere: { origin: string; requests: number; close(): Promise<void> };
  let worker: TestWorker;
  let instance: TestInstance;
  let token: string;
  let cookie: string;

  beforeAll(async () => {
    // A second origin that is not on the list of the connection. It counts each request.
    let requests = 0;
    const other = createServer((_req, res) => {
      requests += 1;
      res.end('<p>elsewhere</p>');
    });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    elsewhere = {
      origin: `http://127.0.0.1:${(other.address() as AddressInfo).port}`,
      get requests() {
        return requests;
      },
      close: () => new Promise((done) => other.close(() => done())),
    };
    site = await startFakeSite({
      pages: {
        '/': `<a id="away" href="${elsewhere.origin}/">Away</a>`,
        '/orders': '<table id="orders"><tr><td>A-1</td></tr><tr><td>A-2</td></tr></table>',
      },
      login: { username: 'ada', password: 'correct horse', code: '123456' },
    });
    portal = site.origin;
    worker = await startTestWorker();
    instance = await startTestInstance(appModule(site.origin), {
      browserWorker: worker,
      consoleRoot: null,
      env: { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' },
    });
    const { account, inviteUrl } = await instance.app.modules()!.identity.createOwner({ email, displayName: 'Ada', appRoles: ['portal-user'] });
    const accepted = await fetch(`${instance.url}/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`, {
      method: 'POST',
      headers: { origin: instance.url, 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(accepted.status).toBe(200);
    cookie = accepted.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    token = (await instance.accessToken({ email, password, resource: 'v1' })).accessToken;
    await instance.browser.seed('portal', { owner: account.id, state: site.newSession() });
  }, 120_000);

  afterAll(async () => {
    await instance?.close();
    await worker?.close();
    await site?.close();
    await elsewhere?.close();
  }, 60_000);

  const api = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${instance.url}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    expect(res.ok).toBe(true);
    return (await res.json()) as { id: string; status: string; result?: unknown; wait?: { name: string } };
  };

  /** A console read with the session cookie: a browser connection needs a session caller. */
  const connectionOf = async (name: string) => {
    const res = await fetch(`${instance.url}/v1/browser-connections/${name}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as { status: string; session: unknown };
  };

  const openContexts = async (): Promise<number> => {
    const use = useWorker(worker);
    try {
      return (await use.browser()).contexts().length;
    } finally {
      await use.release();
    }
  };

  /** Opens the login view WebSocket with the session cookie and the Origin of the console. */
  const openView = async (name: string): Promise<View> => {
    const url = `${instance.url.replace(/^http/, 'ws')}/v1/browser-connections/${name}/login-view?width=1024&height=640`;
    // The WebSocket of Node.js takes headers, so the test sends the cookie and the Origin as a browser does.
    const ws = new WebSocket(url, { headers: { cookie, origin: instance.url } } as unknown as string[]);
    ws.binaryType = 'arraybuffer';
    const view: View = {
      ws,
      messages: [],
      frames: 0,
      closed: new Promise((done) => ws.addEventListener('close', () => done())),
      key(key, keyCode, text = '') {
        ws.send(JSON.stringify({ type: 'key', key, code: '', keyCode, text, modifiers: 0 }));
      },
      type(text) {
        for (const char of text) view.key(char, char.toUpperCase().charCodeAt(0), char);
      },
    };
    ws.addEventListener('message', (message: MessageEvent) => {
      if (typeof message.data === 'string') view.messages.push(JSON.parse(message.data) as View['messages'][number]);
      else view.frames += 1;
    });
    await expect.poll(() => view.messages[0]?.type, { timeout: 30_000 }).toBe('ready');
    await expect.poll(() => view.frames, { timeout: 10_000 }).toBeGreaterThan(0);
    return view;
  };

  /** The page of the login view on the worker. The instance shares its worker connection with the test. */
  const viewPage = async (): Promise<Page> => {
    const use = useWorker(worker);
    try {
      // The session check opens a second page for a moment, so the first page is the view.
      const contexts = (await use.browser()).contexts();
      expect(contexts).toHaveLength(1);
      return contexts[0]!.pages()[0]!;
    } finally {
      await use.release();
    }
  };

  it('the owner types the user name, the password and the code; the session saves, and the waiting run continues', async () => {
    await instance.browser.expireSession('portal');
    const { id } = await api('/v1/workflows/read-orders/runs', { method: 'POST', body: JSON.stringify({ input: {} }) });
    const waiting = await api(`/v1/runs/${id}?wait=30`);
    expect(waiting.status).toBe('waiting');
    expect(waiting.wait?.name).toMatch(/^relogin:portal:/);

    const view = await openView('portal');
    // Tab moves the focus to the next field, and Enter submits the form.
    view.key('Tab', 9);
    view.type('ada');
    view.key('Tab', 9);
    view.type('correct horse');
    view.key('Enter', 13, '\r');
    const page = await viewPage();
    await page.waitForURL(/\/login\/code$/, { timeout: 10_000 });
    view.key('Tab', 9);
    view.type('123456');
    view.key('Enter', 13, '\r');

    await view.closed;
    expect(view.messages.at(-1)).toEqual({ type: 'saved' });
    expect(await openContexts()).toBe(0);
    expect((await connectionOf('portal')).status).toBe('active');
    let run = await api(`/v1/runs/${id}?wait=30&status=waiting`);
    while (run.status === 'running') run = await api(`/v1/runs/${id}?wait=30&status=running`);
    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ rows: 2 });
  }, 120_000);

  it('a text event fills the focused field, and a copy gives the selected text but no text of a password field (#910)', async () => {
    const view = await openView('links');
    const page = await viewPage();
    await page.locator('#username').waitFor({ timeout: 10_000 });
    const copy = async (): Promise<unknown> => {
      const before = view.messages.filter((message) => message.type === 'copied').length;
      view.ws.send(JSON.stringify({ type: 'copy' }));
      await expect.poll(() => view.messages.filter((message) => message.type === 'copied').length, { timeout: 10_000 }).toBe(before + 1);
      return view.messages.filter((message) => message.type === 'copied').at(-1);
    };

    view.key('Tab', 9);
    view.ws.send(JSON.stringify({ type: 'text', text: 'ada' }));
    await expect.poll(() => page.inputValue('#username'), { timeout: 10_000 }).toBe('ada');
    view.key('Tab', 9);
    view.ws.send(JSON.stringify({ type: 'text', text: 'correct horse' }));
    await expect.poll(() => page.inputValue('#password'), { timeout: 10_000 }).toBe('correct horse');

    // The selected text of the page.
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      // The text node "User name " of the first label.
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('label')!.firstChild!);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
    expect(await copy()).toEqual({ type: 'copied', text: 'User name ' });
    // The selected part of the value of a focused input.
    await page.evaluate(() => {
      const field = document.querySelector<HTMLInputElement>('#username')!;
      field.focus();
      field.setSelectionRange(0, 2);
    });
    expect(await copy()).toEqual({ type: 'copied', text: 'ad' });
    // A password field gives no text.
    await page.evaluate(() => {
      const field = document.querySelector<HTMLInputElement>('#password')!;
      field.focus();
      field.select();
    });
    expect(await copy()).toEqual({ type: 'copied', text: '' });

    view.ws.close();
    await expect.poll(openContexts, { timeout: 10_000 }).toBe(0);
  }, 120_000);

  it('a link to a different origin does not load in the view, Back and Forward do not load it either, and a cancel saves nothing and leaves no context', async () => {
    const before = await connectionOf('links');
    const view = await openView('links');
    view.key('Tab', 9);
    view.type('ada');
    view.key('Tab', 9);
    view.type('correct horse');
    view.key('Enter', 13, '\r');
    const page = await viewPage();
    await page.waitForURL(/\/login\/code$/, { timeout: 10_000 });
    view.key('Tab', 9);
    view.type('123456');
    view.key('Enter', 13, '\r');
    await page.locator('#away').waitFor({ timeout: 10_000 });
    // The tab order of the home page: the link #logout, then the link #away.
    view.key('Tab', 9);
    view.key('Tab', 9);
    view.key('Enter', 13, '\r');
    // The filter proxy answers 403, so the page gets no reply from the other origin.
    await expect.poll(() => page.url(), { timeout: 10_000 }).toBe(`${elsewhere.origin}/`);
    expect(await page.content()).not.toContain('elsewhere');
    expect(elsewhere.requests).toBe(0);

    // The URL bar of the console follows the page, and Back and Forward move it in its history (#885).
    const lastPage = () => view.messages.filter((message) => message.type === 'page').at(-1);
    await expect.poll(lastPage, { timeout: 10_000 }).toEqual({ type: 'page', url: `${elsewhere.origin}/`, back: true, forward: false });
    view.ws.send(JSON.stringify({ type: 'back' }));
    await expect.poll(lastPage, { timeout: 10_000 }).toEqual({ type: 'page', url: `${site.origin}/`, back: true, forward: true });
    view.ws.send(JSON.stringify({ type: 'forward' }));
    await expect.poll(lastPage, { timeout: 10_000 }).toEqual({ type: 'page', url: `${elsewhere.origin}/`, back: true, forward: false });
    // The filter proxy refuses the other origin again.
    expect(await page.content()).not.toContain('elsewhere');
    expect(elsewhere.requests).toBe(0);

    view.ws.close();
    await expect.poll(openContexts, { timeout: 10_000 }).toBe(0);
    expect(await connectionOf('links')).toEqual(before);
  }, 120_000);
});
