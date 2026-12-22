import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { systemClock } from '../../src/contracts/index.js';
import type { AccountId, Caller, LoginViewMessage } from '../../src/contracts/index.js';
import { browserMigrations, createBrowser } from '../../src/browser/index.js';
import { LOGIN_VIEW_CHECK_MS, LOGIN_VIEW_MAX_TEXT } from '../../src/browser/login-view.js';
import type { BrowserSettingsInput, RunningBrowser } from '../../src/browser/index.js';
import type { RunningServer } from '../../src/server/index.js';
import type { SqlMigration } from '../../src/store/index.js';
import { PUBLIC_URL, newServerHarness } from '../server/support/harness.js';
import type { ServerHarness } from '../server/support/harness.js';
import type { BrowserDriver, LoginViewPage, StorageState } from '@zelkovajs/adapter-kit/contracts';

import { MARKER, sessionWith } from './support.js';

// The login view (#417) on a fake page: the limits of the view, and the relay of the frames and the input. The test
// in packages/adapter-browser/test/login-view.test.ts runs the view on a real worker.

let h: ServerHarness;
let browser: RunningBrowser;
let server: RunningServer | undefined;
/** The address of the listening server, for example `ws://127.0.0.1:41234`. */
let base: string;

/** A fake page of the worker. It records each CDP call. */
interface FakePage extends LoginViewPage {
  calls: Array<[string, Record<string, unknown> | undefined]>;
  closed: boolean;
  /** The state that the next session check gives. */
  state: StorageState | null;
  /** The answer of each CDP method. Each other method answers `{}`. */
  answers: Record<string, unknown>;
  frame(data: string): void;
  navigate(): void;
}

let pages: FakePage[];
/** The interval of the checks of a login view in the test. A test of the interval makes it short. */
let checkMs: number;
/** The state that each `openLoginView` call got. */
let opened: Array<StorageState | null>;

function fakePage(): FakePage {
  let onFrame: (frame: { data: string; sessionId: number }) => void = () => {};
  let onNavigate: () => void = () => {};
  let next = 1;
  const page: FakePage = {
    calls: [],
    closed: false,
    state: null,
    answers: {},
    async send(method, params) {
      if (page.closed) throw new Error('Target page, context or browser has been closed');
      page.calls.push([method, params]);
      return page.answers[method] ?? {};
    },
    onFrame: (listener) => {
      onFrame = listener;
    },
    onNavigate: (listener) => {
      onNavigate = listener;
    },
    loggedIn: async () => page.state,
    async close() {
      page.closed = true;
    },
    frame: (data) => onFrame({ data, sessionId: next++ }),
    navigate: () => onNavigate(),
  };
  return page;
}

const driver: BrowserDriver = {
  check: async () => null,
  openLoginView: async (state) => {
    opened.push(state);
    const page = fakePage();
    pages.push(page);
    return page;
  },
};

beforeAll(async () => {
  h = await newServerHarness();
  for (const migration of browserMigrations as SqlMigration[]) for (const statement of migration.sql) await h.pg.query(statement);
});

afterAll(async () => {
  await browser?.close();
  await server?.fastify.close();
  await h?.close();
});

async function startBrowser(settings: BrowserSettingsInput = {}): Promise<void> {
  await browser?.close();
  browser = createBrowser({
    store: h.store,
    logger: h.logger,
    access: h.access,
    declarations: [{ name: 'portal', adapter: 'portal', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login', maxContexts: 1 }],
    settings,
    clock: { ...systemClock, setTimeout: (callback, ms) => systemClock.setTimeout(callback, ms === LOGIN_VIEW_CHECK_MS ? checkMs : ms) },
    instanceId: 'test-instance',
    out: (line) => h.lines.push(JSON.parse(line) as Record<string, unknown>),
  });
  browser.drivers.set('portal', driver);
  await browser.start();
  await server?.fastify.close();
  server = h.serverWith({ browser: browser.connections });
  await server.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `ws://127.0.0.1:${(server.fastify.server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  await browser?.close();
  pages = [];
  opened = [];
  checkMs = LOGIN_VIEW_CHECK_MS;
  await h.pg.query('delete from browser_leases');
  await h.pg.query('delete from browser_connections');
  await h.pg.query("delete from logs where kind = 'admin'");
  await startBrowser();
});

const session = (accountId: AccountId): Caller => ({ accountId, accountKind: 'person', via: { kind: 'session' } });

/** A WebSocket client of the login view, with each text message and each frame that it got. */
interface Client {
  ws: WebSocket;
  messages: LoginViewMessage[];
  frames: Buffer[];
  closed: Promise<void>;
}

/** Opens the WebSocket on the listening server, as a browser does, and waits for the open or the close. */
async function open(cookie: string, query = '?width=800&height=600'): Promise<Client> {
  const messages: LoginViewMessage[] = [];
  const frames: Buffer[] = [];
  // The WebSocket of Node.js takes headers, so the test sends the cookie and the Origin of the console.
  const ws = new WebSocket(`${base}/v1/browser-connections/portal/login-view${query}`, { headers: { cookie, origin: PUBLIC_URL } } as unknown as string[]);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (message: MessageEvent) => {
    if (typeof message.data === 'string') messages.push(JSON.parse(message.data) as LoginViewMessage);
    else frames.push(Buffer.from(message.data as ArrayBuffer));
  };
  const closed = new Promise<void>((done) => ws.addEventListener('close', () => done()));
  await new Promise<void>((done) => {
    ws.addEventListener('open', () => done());
    void closed.then(done);
  });
  return { ws, messages, frames, closed };
}

/** The HTTP status of an upgrade that the server refuses. */
async function refused(cookie: string, origin: string): Promise<string> {
  return server!.fastify
    .injectWS('/v1/browser-connections/portal/login-view', { headers: { cookie, origin } })
    .then(
      (ws) => {
        ws.terminate();
        return 'opened';
      },
      (error: Error) => error.message,
    );
}

async function setOwner(owner: AccountId): Promise<void> {
  await browser.connections.setOwner(session(h.alice.id), 'portal', owner);
}

/** The admin entries of the login view, oldest first. */
async function viewEntries(): Promise<Array<Record<string, unknown>>> {
  const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
  return logs.items
    .map((item) => item.meta ?? {})
    .filter((meta) => meta['action'] === 'browser.login-view')
    .reverse();
}

async function liveLeases(): Promise<number> {
  return Number((await h.pg.query<{ n: string }>(`select count(*) as n from browser_leases`)).rows[0]!.n);
}

describe('the login view WebSocket', () => {
  it('a member who is not the owner, and a page on a different origin, get 403', async () => {
    expect(await refused(h.bob.cookie, PUBLIC_URL)).toBe('Unexpected server response: 403');
    await setOwner(h.bob.id);
    expect(await refused(h.bob.cookie, 'https://evil.example')).toBe('Unexpected server response: 403');
    expect(await refused(h.bob.cookie, '')).toBe('Unexpected server response: 403');
    expect(await refused('', PUBLIC_URL)).toBe('Unexpected server response: 401');
    expect(pages).toHaveLength(0);
    // The owner from the console origin gets the view.
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]).toEqual({ type: 'ready', width: 800, height: 600 });
    client.ws.close();
    await client.closed;
  });

  it('relays each frame and each input event, and keeps the viewport within 1280 x 720', async () => {
    const client = await open(h.alice.cookie, '?width=4000&height=100');
    await expect.poll(() => client.messages[0]).toEqual({ type: 'ready', width: 1280, height: 240 });
    const page = pages[0]!;
    expect(page.calls[0]).toEqual(['Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 240 }]);
    page.frame(Buffer.from('jpeg-1').toString('base64'));
    await expect.poll(() => client.frames.map(String)).toEqual(['jpeg-1']);
    expect(page.calls).toContainEqual(['Page.screencastFrameAck', { sessionId: 1 }]);

    const send = (event: unknown) => client.ws.send(JSON.stringify(event));
    send({ type: 'key', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0 });
    send({ type: 'key', key: 'Tab', code: 'Tab', keyCode: 9, text: '', modifiers: 8 });
    send({ type: 'text', text: '안녕하세요' });
    send({ type: 'mousedown', x: 10, y: 20, button: 0, buttons: 1, clickCount: 2, modifiers: 0 });
    send({ type: 'mousemove', x: 11, y: 21, button: 0, buttons: 1, clickCount: 0, modifiers: 0 });
    send({ type: 'wheel', x: 11, y: 21, deltaX: 0, deltaY: 120, modifiers: 0 });
    // A message that is not an input event changes nothing.
    send({ type: 'eval', code: 'alert(1)' });
    client.ws.send('not json');
    await expect.poll(() => page.calls.filter(([method]) => method.startsWith('Input.')).length).toBe(8);
    expect(page.calls.filter(([method]) => method.startsWith('Input.'))).toEqual([
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0, text: 'a' }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0 }],
      ['Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 }],
      ['Input.insertText', { text: '안녕하세요' }],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20, modifiers: 0, button: 'left', buttons: 1, clickCount: 2 }],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 11, y: 21, modifiers: 0, button: 'left', buttons: 1, clickCount: 0 }],
      ['Input.dispatchMouseEvent', { type: 'mouseWheel', x: 11, y: 21, deltaX: 0, deltaY: 120, modifiers: 0 }],
    ]);
    client.ws.close();
    await client.closed;
  });

  it('answers each copy with one read of the selection and one copied message, cut to the limit (#910)', async () => {
    const client = await open(h.alice.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    const page = pages[0]!;
    const send = (event: unknown) => client.ws.send(JSON.stringify(event));
    const reads = () => page.calls.filter(([method, params]) => method === 'Runtime.evaluate' && params?.['returnByValue'] === true);
    const copied = () => client.messages.filter((message) => message.type === 'copied');

    // No read of the selection before a copy of the person.
    expect(reads()).toHaveLength(0);
    page.answers['Runtime.evaluate'] = { result: { type: 'string', value: 'ID A-7' } };
    send({ type: 'copy' });
    await expect.poll(copied).toEqual([{ type: 'copied', text: 'ID A-7' }]);
    expect(reads()).toHaveLength(1);

    // No selection gives an empty text.
    page.answers['Runtime.evaluate'] = { result: { type: 'string', value: '' } };
    send({ type: 'copy' });
    await expect.poll(() => copied().length).toBe(2);
    expect(copied()[1]).toEqual({ type: 'copied', text: '' });

    // A long selection is cut to LOGIN_VIEW_MAX_TEXT.
    page.answers['Runtime.evaluate'] = { result: { type: 'string', value: 'x'.repeat(LOGIN_VIEW_MAX_TEXT + 5) } };
    send({ type: 'copy' });
    await expect.poll(() => copied().length).toBe(3);
    expect(copied()[2]).toEqual({ type: 'copied', text: 'x'.repeat(LOGIN_VIEW_MAX_TEXT) });

    // A copied message from the console is not an input event. The scroll after it shows that the core read it.
    send({ type: 'copied', text: 'from the console' });
    send({ type: 'scroll', x: 0, y: 0 });
    await expect.poll(() => page.calls.some(([, params]) => params?.['expression'] === 'window.scrollTo(0, 0)')).toBe(true);
    expect(reads()).toHaveLength(3);
    expect(copied()).toHaveLength(3);
    client.ws.close();
    await client.closed;
  });

  it('sends the URL, the history and the scroll position of the page, and moves the page only in its own history (#885)', async () => {
    const client = await open(h.alice.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    const page = pages[0]!;
    const send = (event: unknown) => client.ws.send(JSON.stringify(event));
    const history = (currentIndex: number) => ({
      currentIndex,
      entries: [
        { id: 11, url: 'https://portal.example.test/login' },
        { id: 12, url: 'https://portal.example.test/login/code' },
      ],
    });

    const moves = () => page.calls.filter(([method]) => method === 'Page.navigateToHistoryEntry' || method === 'Runtime.evaluate');
    // The first page has no history, so the view sends nothing for Back. The scroll after it shows that the core read it.
    send({ type: 'back' });
    send({ type: 'scroll', x: 0, y: 0 });
    await expect.poll(() => moves().length).toBe(1);
    page.answers['Page.getNavigationHistory'] = history(1);
    page.navigate();
    await expect
      .poll(() => client.messages.filter((message) => message.type === 'page').at(-1))
      .toEqual({ type: 'page', url: 'https://portal.example.test/login/code', back: true, forward: false });

    page.answers['Page.getLayoutMetrics'] = { cssContentSize: { width: 800, height: 2400.4 }, cssVisualViewport: { pageX: 0, pageY: 300.2 } };
    page.frame(Buffer.from('jpeg-1').toString('base64'));
    await expect.poll(() => client.messages.filter((message) => message.type === 'scroll')).toEqual([{ type: 'scroll', x: 0, y: 300, width: 800, height: 2400 }]);
    // A frame with the same position sends no second message.
    page.frame(Buffer.from('jpeg-2').toString('base64'));
    await expect.poll(() => client.frames.length).toBe(2);

    send({ type: 'back' });
    await expect.poll(() => moves().length).toBe(2);
    // The last entry has nothing after it, so Forward does nothing. The scroll after it shows that the core read it.
    send({ type: 'forward' });
    send({ type: 'scroll', x: 0, y: 1200 });
    await expect.poll(() => moves().length).toBe(3);
    page.answers['Page.getNavigationHistory'] = history(0);
    send({ type: 'forward' });
    // A URL, a negative position and a script are not input events.
    send({ type: 'navigate', url: 'https://evil.example/' });
    send({ type: 'scroll', x: -1, y: 0 });
    send({ type: 'scroll', x: 0, y: '0); alert(1' });
    send({ type: 'scroll', x: 5, y: 0 });
    await expect.poll(() => moves().length).toBe(5);
    expect(moves()).toEqual([
      ['Runtime.evaluate', { expression: 'window.scrollTo(0, 0)' }],
      ['Page.navigateToHistoryEntry', { entryId: 11 }],
      ['Runtime.evaluate', { expression: 'window.scrollTo(0, 1200)' }],
      ['Page.navigateToHistoryEntry', { entryId: 12 }],
      ['Runtime.evaluate', { expression: 'window.scrollTo(5, 0)' }],
    ]);
    expect(client.messages.filter((message) => message.type === 'scroll')).toHaveLength(1);
    client.ws.close();
    await client.closed;
  });

  it('reads the history again when Chromium refuses it or still shows the old entry after a navigation (#906)', async () => {
    const client = await open(h.alice.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    const page = pages[0]!;
    const history = (currentIndex: number) => ({
      currentIndex,
      entries: [
        { id: 11, url: 'https://portal.example.test/login' },
        { id: 12, url: 'https://portal.example.test/login/code' },
      ],
    });
    const lastPage = () => client.messages.filter((message) => message.type === 'page').at(-1);
    page.answers['Page.getNavigationHistory'] = history(0);
    await expect.poll(lastPage).toEqual({ type: 'page', url: 'https://portal.example.test/login', back: false, forward: true });

    // After the navigation event, the first read fails and the second read gives the old entry.
    const send = page.send.bind(page);
    let reads = 0;
    page.send = async (method, params) => {
      if (method !== 'Page.getNavigationHistory') return send(method, params);
      reads += 1;
      if (reads === 1) throw new Error('Not attached to an active page');
      return reads === 2 ? history(0) : history(1);
    };
    page.navigate();
    await expect.poll(lastPage).toEqual({ type: 'page', url: 'https://portal.example.test/login/code', back: true, forward: false });
    expect(reads).toBe(3);

    // A navigation that keeps the same history stops after 40 reads in about 2 seconds.
    page.navigate();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(reads).toBe(43);
    client.ws.close();
    await client.closed;
  });

  it('a second person gets busy; after the cancel, nothing is saved and no context stays open', async () => {
    await setOwner(h.bob.id);
    const first = await open(h.bob.cookie);
    await expect.poll(() => first.messages[0]?.type).toBe('ready');
    const second = await open(h.alice.cookie);
    await second.closed;
    expect(second.messages).toEqual([{ type: 'busy', by: 'Bob' }]);
    expect(pages).toHaveLength(1);

    first.ws.close();
    await first.closed;
    await expect.poll(() => pages[0]!.closed).toBe(true);
    await expect.poll(liveLeases).toBe(0);
    const row = await browser.connections.get(session(h.alice.id), 'portal');
    expect(row).toMatchObject({ status: 'needs-login', session: null });
    await expect.poll(viewEntries).toEqual([
      expect.objectContaining({ event: 'start', target: 'portal' }),
      expect.objectContaining({ event: 'end', result: 'cancelled' }),
    ]);
    // After the cancel, the second person can open the view.
    const third = await open(h.alice.cookie);
    await expect.poll(() => third.messages[0]?.type).toBe('ready');
    third.ws.close();
    await third.closed;
  });

  it('a new view of the same person replaces the old one, for example after a reload of the page', async () => {
    const first = await open(h.alice.cookie);
    await expect.poll(() => first.messages[0]?.type).toBe('ready');
    const second = await open(h.alice.cookie);
    await expect.poll(() => second.messages[0]?.type).toBe('ready');
    await first.closed;
    expect(first.messages.at(-1)).toEqual({ type: 'closed', reason: 'cancelled' });
    expect(pages.map((page) => page.closed)).toEqual([true, false]);
    second.ws.close();
    await second.closed;
  });

  it('saves the session after a passed check, then sends saved and closes the context', async () => {
    await setOwner(h.bob.id);
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    const page = pages[0]!;
    page.state = sessionWith('after-login');
    page.navigate();
    await client.closed;
    expect(client.messages.at(-1)).toEqual({ type: 'saved' });
    expect(page.closed).toBe(true);
    expect(await liveLeases()).toBe(0);
    expect(await browser.connections.get(session(h.bob.id), 'portal')).toMatchObject({ status: 'active', session: { updatedBy: h.bob.id } });
    expect(JSON.stringify((await browser.sessions.read('portal')).state)).toContain('after-login');
    const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
    expect(logs.items.find((item) => item.meta?.['action'] === 'browser.session-saved')?.meta).toMatchObject({ via: 'login-view' });
    expect((await viewEntries()).map((meta) => meta['result'] ?? meta['event'])).toEqual(['start', 'saved']);
  });

  it('gives the stored session only to the person of the last login (#816)', async () => {
    await setOwner(h.bob.id);
    await browser.saveSession('portal', sessionWith('login-of-bob'), h.bob.id);
    // The write-back of a run keeps the person of the login.
    const { version } = await browser.sessions.read('portal');
    await browser.sessions.write('portal', sessionWith('after-a-run'), version);

    // alice holds zelkova:adapters, but the login is not hers.
    const admin = await open(h.alice.cookie);
    await expect.poll(() => admin.messages[0]?.type).toBe('ready');
    admin.ws.close();
    await admin.closed;
    await expect.poll(liveLeases).toBe(0);
    const owner = await open(h.bob.cookie);
    await expect.poll(() => owner.messages[0]?.type).toBe('ready');
    owner.ws.close();
    await owner.closed;

    expect(opened[0]).toBeNull();
    expect(JSON.stringify(opened[1])).toContain('after-a-run');
  });

  it('gives no stored session after a session write of an older release', async () => {
    await setOwner(h.bob.id);
    await browser.saveSession('portal', sessionWith('login-of-bob'), h.bob.id);
    // An older instance saves a login of a different person, and writes neither login column.
    await h.pg.query(`update browser_connections set session_version = session_version + 1, session_updated_by = $1`, [h.alice.id]);
    const { version } = await browser.sessions.read('portal');
    await browser.sessions.write('portal', sessionWith('after-a-run'), version);
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    client.ws.close();
    await client.closed;
    expect(opened).toEqual([null]);
  });

  it('gives the login person only to a row that a person saved, at the migration', async () => {
    const second = (browserMigrations as SqlMigration[])[1]!;
    await h.pg.query('alter table browser_connections drop column session_login_by, drop column session_login_version');
    await h.pg.query(
      `insert into browser_connections (name, adapter, origins, login_url, status, session_enc, session_version, session_updated_by)
       values ('by-person', 'a', '{}', 'https://a.test/', 'active', decode('00', 'hex'), 3, $1), ('by-run', 'a', '{}', 'https://a.test/', 'active', decode('00', 'hex'), 5, null),
              ('logged-out', 'a', '{}', 'https://a.test/', 'needs-login', null, 2, $1)`,
      [h.bob.id],
    );
    for (const statement of second.sql) await h.pg.query(statement);
    const rows = await h.pg.query<{ name: string; session_login_by: string | null; session_login_version: string | null }>(
      `select name, session_login_by, session_login_version::text from browser_connections where name <> 'portal' order by name`,
      [],
    );
    expect(rows.rows).toEqual([
      { name: 'by-person', session_login_by: h.bob.id, session_login_version: '3' },
      { name: 'by-run', session_login_by: null, session_login_version: null },
      { name: 'logged-out', session_login_by: null, session_login_version: null },
    ]);
  });

  it('gives no stored session after a log out', async () => {
    await setOwner(h.bob.id);
    await browser.saveSession('portal', sessionWith('login-of-bob'), h.bob.id);
    await browser.connections.logOut(session(h.bob.id), 'portal');
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    client.ws.close();
    await client.closed;
    expect(opened).toEqual([null]);
  });

  it('saves no session of a person who lost the owner role during the view (#817)', async () => {
    await setOwner(h.bob.id);
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    await setOwner(h.alice.id);
    const page = pages[0]!;
    page.state = sessionWith('login-of-bob');
    page.navigate();
    await client.closed;
    expect(client.messages.at(-1)).toEqual({ type: 'closed', reason: 'error' });
    expect(await browser.sessions.read('portal')).toMatchObject({ state: null });
    expect(await browser.connections.get(session(h.alice.id), 'portal')).toMatchObject({ status: 'needs-login', session: null });
  });

  /** Opens the view of the owner Bob with a short interval. */
  async function openForBob(): Promise<Client> {
    await setOwner(h.bob.id);
    checkMs = 50;
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    return client;
  }

  /** The view ended with `error` at a check of the interval, and saved nothing. */
  async function endedWithoutSave(client: Client): Promise<void> {
    await client.closed;
    expect(client.messages.at(-1)).toEqual({ type: 'closed', reason: 'error' });
    expect(pages[0]!.closed).toBe(true);
    expect(await liveLeases()).toBe(0);
    expect(await browser.sessions.read('portal')).toMatchObject({ state: null });
    expect((await viewEntries()).map((meta) => meta['result'] ?? meta['event'])).toEqual(['start', 'error']);
  }

  it('ends at the next check after the suspension of the account, and saves nothing (#822)', async () => {
    const client = await openForBob();
    // The harness shares the account, so the test changes only the status and puts it back.
    await h.pg.query(`update accounts set status = 'suspended' where id = $1`, [h.bob.id]);
    // Bob is the owner still, so only the new check stops the save of this session.
    pages[0]!.state = sessionWith('login-of-bob');
    try {
      await endedWithoutSave(client);
    } finally {
      await h.pg.query(`update accounts set status = 'active' where id = $1`, [h.bob.id]);
    }
  });

  it('checks the person before the save, also between two checks of the interval (#822)', async () => {
    await setOwner(h.bob.id);
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    await h.pg.query(`update accounts set status = 'suspended' where id = $1`, [h.bob.id]);
    try {
      // The interval is 5 seconds here, so only the check before the save can stop this save.
      pages[0]!.state = sessionWith('login-of-bob');
      pages[0]!.navigate();
      await endedWithoutSave(client);
    } finally {
      await h.pg.query(`update accounts set status = 'active' where id = $1`, [h.bob.id]);
    }
  });

  it('ends at the next check after the end of the session of the person, and saves nothing (#822)', async () => {
    const client = await openForBob();
    // A different token is the same as a deleted session row. The test puts the token back.
    await h.pg.query(`update auth_sessions set token = token || '-revoked' where user_id = $1`, [h.bob.id]);
    // Bob is the owner still, so only the new check stops the save of this session.
    pages[0]!.state = sessionWith('login-of-bob');
    try {
      await endedWithoutSave(client);
    } finally {
      await h.pg.query(`update auth_sessions set token = replace(token, '-revoked', '') where user_id = $1`, [h.bob.id]);
    }
  });

  it('ends at the next check after the person lost the owner role, and saves nothing (#822)', async () => {
    const client = await openForBob();
    await setOwner(h.alice.id);
    await endedWithoutSave(client);
  });

  it('ends after a lost right also when the session check of the site does not answer (#822)', async () => {
    const client = await openForBob();
    pages[0]!.loggedIn = () => new Promise(() => {});
    pages[0]!.navigate();
    await setOwner(h.alice.id);
    await endedWithoutSave(client);
  });

  it('keeps the view of a person who keeps the right open across the checks (#822)', async () => {
    const client = await openForBob();
    await systemClock.sleep(300);
    expect(client.messages).toEqual([{ type: 'ready', width: 800, height: 600 }]);
    expect(pages[0]!.closed).toBe(false);
    client.ws.close();
    await client.closed;
    await expect.poll(() => liveLeases()).toBe(0);
  });

  it('ends at browser.loginViewTimeout and saves nothing', async () => {
    await startBrowser({ loginViewTimeout: '1s' });
    const client = await open(h.alice.cookie);
    await client.closed;
    expect(client.messages).toEqual([{ type: 'ready', width: 800, height: 600 }, { type: 'closed', reason: 'timeout' }]);
    expect(pages[0]!.closed).toBe(true);
    expect(await liveLeases()).toBe(0);
    expect((await viewEntries()).map((meta) => meta['result'] ?? meta['event'])).toEqual(['start', 'timeout']);
  });

  it('closes each open view when the browser module closes', async () => {
    const client = await open(h.alice.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    await browser.close();
    await client.closed;
    expect(client.messages.at(-1)).toEqual({ type: 'closed', reason: 'cancelled' });
    expect(pages[0]!.closed).toBe(true);
    expect(await liveLeases()).toBe(0);
  });

  it('no log entry, output line or reply holds a frame, a key, a copied text or the session', async () => {
    await setOwner(h.bob.id);
    const client = await open(h.bob.cookie);
    await expect.poll(() => client.messages[0]?.type).toBe('ready');
    const page = pages[0]!;
    page.frame(Buffer.from(`frame-${MARKER}`).toString('base64'));
    client.ws.send(JSON.stringify({ type: 'text', text: `key-${MARKER}` }));
    await expect.poll(() => page.calls.some(([method]) => method === 'Input.insertText')).toBe(true);
    // A copied text goes only to the person (#910).
    page.answers['Runtime.evaluate'] = { result: { type: 'string', value: `copy-${MARKER}` } };
    client.ws.send(JSON.stringify({ type: 'copy' }));
    await expect.poll(() => client.messages.some((message) => message.type === 'copied')).toBe(true);
    page.state = sessionWith(MARKER);
    page.navigate();
    await client.closed;
    expect(JSON.stringify(client.messages.filter((message) => message.type !== 'copied'))).not.toContain(MARKER);
    await h.logger.flush();
    const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
    expect(JSON.stringify(logs.items)).not.toContain(MARKER);
    expect(JSON.stringify(logs.items)).not.toContain(Buffer.from(`frame-${MARKER}`).toString('base64'));
    expect(JSON.stringify(h.lines)).not.toContain(MARKER);
    const reply = await server!.fastify.inject({ method: 'GET', url: '/v1/browser-connections/portal', headers: { cookie: h.bob.cookie } });
    expect(reply.body).not.toContain(MARKER);
  });
});
