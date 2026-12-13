// Trial 0008: the test site. One Fastify server on localhost serves three origins by
// the Host header. Chromium resolves each `*.localhost` name to the loopback address.
//
// - portal.localhost: the site with the login. It sets an HttpOnly cookie, a
//   localStorage value and an IndexedDB record.
// - sso.localhost: a second origin for a login through a different origin.
// - other.localhost: an origin that is not on the allowed list. The server records
//   each request to it, so a check can prove that the request did not arrive.
import { createHash } from 'node:crypto';

import Fastify from 'fastify';
import websocket from '@fastify/websocket';

export const USER = 'alice';
export const PASSWORD = 'correct horse';
export const OTP = '123456';
/** The bytes of the download: 4 MiB that each run makes the same. */
export const DOWNLOAD = Buffer.alloc(4 * 1024 * 1024, 0).map((_, i) => (i * 31) & 0xff);
export const DOWNLOAD_SHA256 = createHash('sha256').update(DOWNLOAD).digest('hex');

const page = (title, body) =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/** The script that writes localStorage and IndexedDB after a login. */
const STORE_SCRIPT = `<script>
localStorage.setItem('portal-pref', JSON.stringify({ lang: 'ko', rows: 50 }));
const open = indexedDB.open('portal-db', 1);
open.onupgradeneeded = () => open.result.createObjectStore('tokens', { keyPath: 'id' });
open.onsuccess = () => {
  const tx = open.result.transaction('tokens', 'readwrite');
  tx.objectStore('tokens').put({ id: 'refresh', value: 'idb-refresh-token' });
  tx.oncomplete = () => { document.body.dataset.stored = 'yes'; };
};
</script>`;

/**
 * Starts the site. `host` is `localhost` for the worker on the host network. The
 * check of Steel Browser gives the address of the Docker bridge, and `name` then maps
 * each site to that one address.
 */
export async function startSite({ host = 'localhost', name } = {}) {
  const sessions = new Set();
  /** Each request that reached other.localhost: its path. */
  const otherHits = [];
  /** Each request that reached sso.localhost: its path. */
  const ssoHits = [];
  const app = Fastify();
  await app.register(websocket);
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body))),
  );

  const origin = (s) => `http://${name ?? `${s}.localhost`}:${app.server.address().port}`;
  const site = (request) => String(request.headers.host ?? '').split('.')[0];
  const cookie = (request, name) =>
    String(request.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim().split('='))
      .find(([key]) => key === name)?.[1];
  const loggedIn = (request) => sessions.has(cookie(request, 'sid') ?? '');
  const login = (reply) => {
    const sid = `s${sessions.size + 1}-${Date.now()}`;
    sessions.add(sid);
    reply.header('set-cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
  };

  app.addHook('onRequest', async (request) => {
    if (site(request) === 'other') otherHits.push(request.url);
    if (site(request) === 'sso') ssoHits.push(request.url);
  });

  app.get('/', async (request, reply) => {
    reply.type('text/html');
    const s = site(request);
    if (s === 'other') {
      // A cookie and a localStorage value that the saved session must not keep.
      reply.header('set-cookie', 'tracker=1; Path=/; SameSite=Lax');
      return page('other', `<p id="other">other origin</p><script>localStorage.setItem('tracker', '1')</script>`);
    }
    if (s === 'sso') return page('sso', '<p>sso</p>');
    return page('portal', loggedIn(request) ? `<p id="status">Logged in as ${USER}</p>` : '<p id="status">Logged out</p><a href="/login">Log in</a>');
  });

  // A login with a user name, a password and a one-time code.
  app.get('/login', async (_request, reply) =>
    reply.type('text/html').send(
      page(
        'login',
        `<form method="post" action="/login">
          <input id="user" name="user"><input id="password" name="password" type="password">
          <input id="otp" name="otp"><button id="submit">Log in</button></form>`,
      ),
    ),
  );
  app.post('/login', async (request, reply) => {
    const { user, password, otp } = request.body ?? {};
    if (user !== USER || password !== PASSWORD || otp !== OTP) return reply.code(401).type('text/html').send(page('login', '<p id="error">Wrong</p>'));
    login(reply);
    return reply.redirect('/account');
  });
  app.get('/account', async (request, reply) => {
    if (!loggedIn(request)) return reply.redirect('/login');
    return reply.type('text/html').send(page('account', `<p id="status">Logged in as ${USER}</p>${STORE_SCRIPT}`));
  });

  // A login through a second origin: portal -> sso -> portal, with a code in the URL.
  app.get('/sso-start', async (_request, reply) => reply.redirect(`${origin('sso')}/authorize?back=${encodeURIComponent(`${origin('portal')}/sso-callback`)}`));
  app.get('/authorize', async (request, reply) => {
    reply.header('set-cookie', 'sso=1; Path=/; HttpOnly; SameSite=Lax');
    return reply.redirect(`${request.query.back}?code=ok`);
  });
  app.get('/sso-callback', async (request, reply) => {
    if (request.query.code !== 'ok') return reply.code(400).send('no code');
    login(reply);
    return reply.redirect('/account');
  });

  // Paths for the origin checks.
  app.get('/redirect-out', async (_request, reply) => reply.redirect(`${origin('other')}/landing`));
  app.get('/bounce', async (_request, reply) => reply.redirect(`${origin('other')}/pixel.png`));
  app.get('/img-bounce', async (_request, reply) => reply.type('text/html').send(page('img', '<img id="img" src="/bounce">')));
  app.get('/landing', async (_request, reply) => reply.type('text/html').send(page('landing', '<p id="landing">landing</p>')));
  app.get('/img-out', async (_request, reply) =>
    reply.type('text/html').send(page('img', `<img id="img" src="${origin('other')}/pixel.png">`)),
  );
  app.get('/pixel.png', async (_request, reply) => reply.type('image/png').send(Buffer.alloc(0)));
  app.get('/fetch-out', async (_request, reply) =>
    reply.type('text/html').send(
      page(
        'fetch',
        `<script>fetch('${origin('other')}/fetched', { mode: 'no-cors' }).then(() => { document.body.dataset.result = 'reply'; }, () => { document.body.dataset.result = 'error'; });</script>`,
      ),
    ),
  );
  app.get('/fetched', async () => 'fetched');

  // A service worker that fetches from other.localhost.
  app.get('/sw-page', async (_request, reply) =>
    reply.type('text/html').send(
      page(
        'sw',
        `<script>
        // \`ready\` can come before \`clients.claim()\`. The probe needs a controller.
        const controlled = () => navigator.serviceWorker.controller ? null
          : new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
        navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(controlled).then(() => {
          document.body.dataset.sw = 'ready';
        }, (e) => { document.body.dataset.sw = 'error: ' + e.message; });
        </script>`,
      ),
    ),
  );
  app.get('/sw.js', async (_request, reply) =>
    reply.type('text/javascript').send(`
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (new URL(e.request.url).pathname === '/sw-probe') {
    e.respondWith(fetch('${origin('other')}/sw-hit', { mode: 'no-cors' }).then(() => new Response('sw reached other'), () => new Response('sw blocked')));
  }
});`),
  );
  app.get('/sw-hit', async () => 'sw-hit');

  // A WebSocket to the same origin and to other.localhost.
  app.get('/ws-page', async (_request, reply) =>
    reply.type('text/html').send(
      page(
        'ws',
        `<script>
        const result = {};
        for (const [key, url] of [['same', '${origin('portal').replace('http', 'ws')}/ws'], ['other', '${origin('other').replace('http', 'ws')}/ws']]) {
          const ws = new WebSocket(url);
          ws.onmessage = (m) => { result[key] = 'message ' + m.data; document.body.dataset.ws = JSON.stringify(result); };
          ws.onerror = () => { result[key] = 'error'; document.body.dataset.ws = JSON.stringify(result); };
        }
        </script>`,
      ),
    ),
  );
  app.get('/ws', { websocket: true }, (socket) => socket.send('hello'));

  // A download, a slow page, and a page for the screencast.
  app.get('/download-page', async (_request, reply) =>
    reply.type('text/html').send(page('download', '<a id="dl" href="/report.bin" download>Download</a>')),
  );
  app.get('/report.bin', async (_request, reply) =>
    reply.header('content-disposition', 'attachment; filename="report.bin"').type('application/octet-stream').send(DOWNLOAD),
  );
  app.get('/slow', async () => new Promise((resolve) => setTimeout(() => resolve('slow'), 15_000)));
  app.get('/typing', async (_request, reply) =>
    reply.type('text/html').send(
      page(
        'typing',
        `<style>body{font:32px sans-serif;margin:20px} #box{width:600px;height:60px;font-size:32px} #spin{width:80px;height:80px;background:#c33;margin-top:20px} #tall{height:3000px}</style>
        <form id="form"><input id="box" autofocus></form><p id="echo"></p><div id="spin"></div><div id="tall"></div>
        <script>
        const box = document.getElementById('box');
        window.submits = 0;
        document.getElementById('form').addEventListener('submit', (e) => { e.preventDefault(); window.submits += 1; });
        box.addEventListener('input', () => { document.getElementById('echo').textContent = box.value; });
        let angle = 0, animate = false;
        window.setAnimate = (on) => { animate = on; };
        (function tick() { if (animate) { angle = (angle + 6) % 360; document.getElementById('spin').style.transform = 'rotate(' + angle + 'deg)'; } requestAnimationFrame(tick); })();
        window.clicks = 0;
        document.addEventListener('click', () => { window.clicks += 1; document.body.style.background = window.clicks % 2 ? '#eef' : '#fff'; });
        </script>`,
      ),
    ),
  );

  await app.listen({ host, port: 0 });
  return { app, origin, otherHits, ssoHits, close: () => app.close() };
}
