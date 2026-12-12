import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { BrowserWorker, StorageState } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';

import { INSTALL_CHROMIUM } from './install-chromium.js';
import { startLocalWorker } from './local-worker.js';

// The test helpers of `@zelkovajs/adapter-browser/testing` (#418). SPECS.md, section
// "Testing module", part 4, states them. No helper reaches a real website.

/** A file that a page of the fake site gives as a download. */
export interface FakeFile {
  body: string | Uint8Array;
  fileName: string;
  /** The default is `application/octet-stream`. */
  contentType?: string;
}

export interface FakeSiteOptions {
  /**
   * The pages behind the login, by path, for example `{ '/orders': '<table>...</table>' }`.
   * A string is the HTML of the page body. A `FakeFile` is a download. The site always
   * has the page `/`.
   */
  pages?: Record<string, string | FakeFile>;
  /** The values of the login form. Without `code`, the login asks for no one-time code. */
  login?: { username: string; password: string; code?: string };
  /** The port on `127.0.0.1`. The default `0` takes a free port. */
  port?: number;
  /**
   * When true, each reply to a logged-in visitor sets a new session cookie, as some sites
   * do. The old cookie stays valid until `endSessions`. The default is false.
   */
  refreshCookie?: boolean;
}

export interface FakeSite {
  /** For example `http://127.0.0.1:41234`. */
  readonly origin: string;
  /** The login form: `<origin>/login`. */
  readonly loginUrl: string;
  /** A new valid session, as the `storageState` after a login. It needs no browser. */
  newSession(): StorageState;
  /** Ends each session. The next session check fails. */
  endSessions(): void;
  /** Stops the site and closes each connection to it. */
  close(): Promise<void>;
}

/** The default values of the login form. */
const DEFAULT_LOGIN = { username: 'user', password: 'password' };
/** The longest body of a form post. */
const MAX_FORM_BYTES = 64 * 1024;

/**
 * Starts a small HTTP site on `127.0.0.1` for a test of a browser adapter. It has a
 * login form, an optional one-time code, a cookie session, the pages and the files of
 * the options. Each logged-in page has the link `#logout`. A visitor with no session
 * goes to the login form.
 */
export async function startFakeSite(options: FakeSiteOptions = {}): Promise<FakeSite> {
  const login: NonNullable<FakeSiteOptions['login']> = options.login ?? DEFAULT_LOGIN;
  const pages: Record<string, string | FakeFile> = { '/': '<h1>Home</h1>', ...options.pages };
  const sessions = new Set<string>();
  // A login that passed the password and waits for its one-time code.
  const pending = new Set<string>();
  let origin = '';

  const html = (body: string): string => `<!doctype html><html><head><title>Fake site</title></head><body>${body}</body></html>`;
  const send = (res: ServerResponse, status: number, body: string, cookie?: string): void => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...(cookie !== undefined ? { 'set-cookie': cookie } : {}) }).end(html(body));
  };
  const redirect = (res: ServerResponse, location: string, cookie?: string): void => {
    res.writeHead(302, { location, ...(cookie !== undefined ? { 'set-cookie': cookie } : {}) }).end();
  };
  const loginForm = (error: string): string =>
    `${error}<form method="post" action="/login"><label>User name <input id="username" name="username"></label>` +
    '<label>Password <input id="password" name="password" type="password"></label><button id="submit" type="submit">Log in</button></form>';
  const codeForm = (error: string): string =>
    `${error}<form method="post" action="/login/code"><label>One-time code <input id="code" name="code" autocomplete="one-time-code"></label>` +
    '<button id="submit" type="submit">Continue</button></form>';
  const wrong = '<p id="error">The values are not correct.</p>';
  const cookieOf = (req: IncomingMessage, name: string): string | undefined =>
    new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
  const newToken = (): string => randomBytes(16).toString('hex');
  const sessionCookie = (sid: string): string => `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`;
  /** Starts a new session, and gives its cookie. */
  const newSessionCookie = (): string => {
    const sid = newToken();
    sessions.add(sid);
    return sessionCookie(sid);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const { pathname } = new URL(req.url ?? '/', origin);
    const form = req.method === 'POST' ? await readForm(req) : new URLSearchParams();
    if (pathname === '/login') {
      if (req.method !== 'POST') return send(res, 200, loginForm(''));
      if (form.get('username') !== login.username || form.get('password') !== login.password) return send(res, 401, loginForm(wrong));
      if (login.code === undefined) return redirect(res, '/', newSessionCookie());
      const token = newToken();
      pending.add(token);
      return redirect(res, '/login/code', `pending=${token}; Path=/login; HttpOnly; SameSite=Lax`);
    }
    if (pathname === '/login/code') {
      const token = cookieOf(req, 'pending');
      if (token === undefined || !pending.has(token)) return redirect(res, '/login');
      if (req.method !== 'POST') return send(res, 200, codeForm(''));
      if (form.get('code') !== login.code) return send(res, 401, codeForm(wrong));
      pending.delete(token);
      return redirect(res, '/', newSessionCookie());
    }
    const sid = cookieOf(req, 'sid');
    if (sid === undefined || !sessions.has(sid)) return redirect(res, '/login');
    if (pathname === '/logout') {
      sessions.delete(sid);
      return redirect(res, '/login', 'sid=; Path=/; Max-Age=0');
    }
    const refreshed = options.refreshCookie === true ? newSessionCookie() : undefined;
    const page = Object.hasOwn(pages, pathname) ? pages[pathname] : undefined;
    if (page === undefined) return send(res, 404, '<p>Not found</p>', refreshed);
    if (typeof page === 'string') return send(res, 200, `<nav><a id="logout" href="/logout">Log out</a></nav><main>${page}</main>`, refreshed);
    res
      .writeHead(200, {
        'content-type': page.contentType ?? 'application/octet-stream',
        'content-disposition': `attachment; filename="${page.fileName.replace(/["\\\r\n]/g, '_')}"`,
        ...(refreshed !== undefined ? { 'set-cookie': refreshed } : {}),
      })
      .end(typeof page.body === 'string' ? page.body : Buffer.from(page.body));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const host = new URL(origin).hostname;

  return {
    origin,
    loginUrl: `${origin}/login`,
    newSession() {
      const sid = newToken();
      sessions.add(sid);
      // The fields of a cookie in a Playwright storageState.
      return { cookies: [{ name: 'sid', value: sid, domain: host, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] };
    },
    endSessions() {
      sessions.clear();
      pending.clear();
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** The fields of a form post. */
async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) throw new Error('The form is too large.');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** A local browser worker. Give it to `startTestInstance` as the option `browserWorker`. */
export interface TestWorker extends BrowserWorker {
  /** The filter proxy of the worker on 127.0.0.1. */
  readonly proxy: string;
  /** Stops the worker, its `run-server` and its browsers. Close the test instance first. */
  close(): Promise<void>;
}

/**
 * Starts a local browser worker: Playwright `run-server` with the local Chromium of
 * `playwright-core`, its gate and its filter proxy, on free ports of `127.0.0.1`. It
 * needs no container. It needs the Chromium build of its `playwright-core`. Its error
 * states the command that installs that build.
 */
export async function startTestWorker(): Promise<TestWorker> {
  if (!existsSync(chromium.executablePath())) {
    throw new Error(`startTestWorker needs the Chromium of playwright-core. ${INSTALL_CHROMIUM}`);
  }
  const worker = await startLocalWorker();
  const { url, secret, proxy } = worker.settings;
  return { url, secret, proxy: proxy!, close: () => worker.close() };
}
