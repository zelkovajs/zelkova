import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { StorageState } from '@zelkovajs/adapter-kit/contracts';

// A small site on 127.0.0.1 for the tests, with a cookie session. No test reaches a
// real website.

export interface FakeSite {
  readonly origin: string;
  /** A new valid session, as the state of a login. */
  login(): StorageState;
  /** Ends each session. */
  endSessions(): void;
  /** When true, each page of a logged-in visitor sets a new session cookie. */
  refresh: boolean;
  /** When true, the page `/orders` ends each session. */
  endOnOrders: boolean;
  /** The value of the session cookie that the site set last. */
  lastCookie: string | null;
  /** The number of open connections that carry a `slow` file reply. */
  slowConnections: number;
  close(): Promise<void>;
}

/** A session state with one cookie, in the field order of Playwright. */
export function stateWith(value: string, origin: string): StorageState {
  const host = new URL(origin).hostname;
  return {
    cookies: [{ name: 'sid', value, domain: host, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
    origins: [],
  };
}

/** The bytes of the file `/file?size=<n>`. */
export function fileBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

export async function startSite(other = 'http://127.0.0.1:9'): Promise<FakeSite> {
  const sessions = new Set<string>();
  const page = (body: string): string => `<!doctype html><html><head><title>Site</title></head><body>${body}</body></html>`;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://site');
    const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    let loggedIn = sid !== undefined && sessions.has(sid);
    if (url.pathname === '/orders' && site.endOnOrders) {
      sessions.clear();
      loggedIn = false;
    }
    const headers: Record<string, string> = { 'content-type': 'text/html' };
    // Chromium asks for the icon after a page loads. That request does not refresh the
    // session, so the last cookie of the site is the one that the page got.
    if (loggedIn && site.refresh && url.pathname !== '/favicon.ico') {
      sessions.delete(sid!);
      const next = randomBytes(8).toString('hex');
      sessions.add(next);
      site.lastCookie = next;
      headers['set-cookie'] = `sid=${next}; Path=/; HttpOnly; SameSite=Lax`;
    }
    if (url.pathname === '/file') {
      const size = Number(url.searchParams.get('size'));
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="report.pdf"' });
      // With `slow`, the reply states no length and sends 64 KiB each 32 ms, about 2 MiB/s.
      if (url.searchParams.has('slow')) {
        site.slowConnections += 1;
        req.socket.once('close', () => (site.slowConnections -= 1));
        const bytes = fileBytes(size);
        let at = 0;
        const timer = setInterval(() => {
          if (at >= size) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(bytes.subarray(at, at + 64 * 1024));
          at += 64 * 1024;
        }, 32);
        res.on('close', () => clearInterval(timer));
        return;
      }
      // With `delay=<ms>`, the reply states no length. It sends 1 KiB, and the rest after the delay.
      if (url.searchParams.has('delay')) {
        const bytes = fileBytes(size);
        res.write(bytes.subarray(0, 1024));
        const timer = setTimeout(() => res.end(bytes.subarray(1024)), Number(url.searchParams.get('delay')));
        res.on('close', () => clearTimeout(timer));
        return;
      }
      // With `chunked`, the reply states no length.
      if (url.searchParams.has('chunked')) {
        const bytes = fileBytes(size);
        for (let at = 0; at < size; at += 64 * 1024) res.write(bytes.subarray(at, at + 64 * 1024));
        res.end();
      } else {
        res.end(fileBytes(size));
      }
      return;
    }
    // A login: a new session, then the account page.
    if (url.pathname === '/sign-in') {
      const next = randomBytes(8).toString('hex');
      sessions.add(next);
      site.lastCookie = next;
      res.writeHead(302, { location: '/account', 'set-cookie': `sid=${next}; Path=/; HttpOnly; SameSite=Lax` }).end();
      return;
    }
    if (url.pathname === '/go') {
      res.writeHead(302, { location: url.searchParams.get('to') ?? `${other}/landing` }).end();
      return;
    }
    // A button that opens a popup window, as the login button of some sites does (#884).
    if (url.pathname === '/opener') {
      const to = JSON.stringify(url.searchParams.get('to') ?? '/popup');
      res.writeHead(200, headers).end(page(`<button id="open" onclick='window.open(${to}, "login", "width=400,height=300")'>Log in</button>`));
      return;
    }
    if (url.pathname === '/popup') {
      res.writeHead(200, headers).end(page('<p id="popup">The login form</p>'));
      return;
    }
    if (url.pathname === '/mixed') {
      const ws = other.replace(/^http/, 'ws');
      res.writeHead(200, headers).end(page(`<img src="${other}/image.png"><script>try { new WebSocket('${ws}/socket'); } catch (e) {}</script>`));
      return;
    }
    // A logged-out visitor of `/studio` goes to the sign-in page, as on a real site (#835).
    if (url.pathname === '/studio' && !loggedIn) {
      res.writeHead(302, { location: '/v3/signin/chooser' }).end();
      return;
    }
    if (!loggedIn) {
      res.writeHead(200, headers).end(page('<a href="/login">Log in</a>'));
      return;
    }
    if (url.pathname === '/download') {
      res.writeHead(200, headers).end(page(`<a id="download" href="/file?${url.searchParams}">Download</a>`));
      return;
    }
    // One click starts two downloads: the first is slow and small, the second is fast and large.
    if (url.pathname === '/download-two') {
      const first = `/file?size=${url.searchParams.get('first')}&delay=1500`;
      const second = `/file?size=${url.searchParams.get('second')}&chunked=1`;
      const script = `document.getElementById('download').onclick = () => { location.href = '${first}'; setTimeout(() => (location.href = '${second}'), 200); };`;
      res.writeHead(200, headers).end(page(`<button id="download">Download all</button><script>${script}</script>`));
      return;
    }
    if (url.pathname === '/orders') {
      res.writeHead(200, headers).end(page('<table id="orders"><tr><td>1</td></tr></table>'));
      return;
    }
    res.writeHead(200, headers).end(page('<button id="logout">Log out</button>'));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const site: FakeSite = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    refresh: false,
    endOnOrders: false,
    lastCookie: null,
    slowConnections: 0,
    login() {
      const value = randomBytes(8).toString('hex');
      sessions.add(value);
      return stateWith(value, site.origin);
    },
    endSessions: () => sessions.clear(),
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
  return site;
}

/** A server on 127.0.0.1 that counts each TCP connection to it. */
export async function startCounter(): Promise<{ origin: string; connections: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = createServer((_req, res) => res.end('the other site'));
  server.on('connection', () => (count += 1));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connections: () => count,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
