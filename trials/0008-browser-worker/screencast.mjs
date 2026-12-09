// Trial 0008: checks 6 and 7 of issue #407. The CDP screencast of a page on the
// worker, relayed to a browser tab through a small Fastify server, and the input
// relayed back. The script runs the relay with two transports: a WebSocket with
// @fastify/websocket, and server-sent events with POST for the input.
//
// A local headless Chromium plays the person: it opens the viewer page of the relay.
// The script measures the frame rate and the time from an input event in the viewer
// to the first frame after it. A person must still watch the view for the delay as
// felt. README.md states how.
//
// Run: node screencast.mjs. It needs Docker, the image in lib.mjs and the Chromium of
// playwright-core 1.65.1 on this computer (`npx playwright-core install chromium`).
// With `--manual`, it keeps the relay open and prints the URL of the viewer.
/* global document, window -- the functions of page.evaluate run in the browser. */
import { request } from 'node:http';
import { writeFileSync } from 'node:fs';

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { chromium } from 'playwright-core';

import { check, cleanup, connectWhenReady, freePort, info, result, secretPath, startWorker } from './lib.mjs';
import { startSite } from './site.mjs';

const manual = process.argv.includes('--manual');
const VIEWPORT = { width: 1280, height: 720 };
const KOREAN = '안녕하세요 비밀번호 123';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return { n: sorted.length, median: at(0.5), p90: at(0.9), max: Math.round(sorted.at(-1) ?? 0) };
};

/**
 * The viewer page. It draws each frame on a canvas and sends each input with an ID and
 * a time. The relay serves it with the Content-Security-Policy of the console (SPECS.md,
 * section Console). That policy allows no `blob:` or `data:` image, so the page draws
 * each frame with `createImageBitmap`, not with an <img>. The script is a separate
 * file, because `script-src 'self'` allows no inline script.
 */
const CONSOLE_CSP = "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const VIEWER_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>login view</title></head>
<body><canvas id="screen" tabindex="0" width="${VIEWPORT.width}" height="${VIEWPORT.height}"></canvas>
<script src="/viewer.js"></script></body></html>`;
const VIEWER_JS = `
const transport = new URLSearchParams(location.search).get('t');
const screen = document.getElementById('screen');
const g = screen.getContext('2d');
window.frames_ = 0; window.bytes = 0; window.delays = []; const sentAt = new Map(); let next = 1;
async function show(meta, blob) {
  window.frames_ += 1; window.bytes += blob.size;
  const bitmap = await createImageBitmap(blob);
  g.drawImage(bitmap, 0, 0);
  bitmap.close();
  const now = performance.now();
  for (const id of meta.after) if (sentAt.has(id)) { window.delays.push(now - sentAt.get(id)); sentAt.delete(id); }
}
let send;
if (transport === 'ws') {
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (m) => {
    const view = new DataView(m.data); const n = view.getUint32(0);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(m.data, 4, n)));
    show(meta, new Blob([new Uint8Array(m.data, 4 + n)], { type: 'image/jpeg' }));
  };
  send = (event) => ws.send(JSON.stringify(event));
  window.ready = new Promise((r) => { ws.onopen = r; });
} else {
  const es = new EventSource('/sse');
  es.onmessage = (m) => {
    const { after, data } = JSON.parse(m.data);
    const bin = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    show({ after }, new Blob([bin], { type: 'image/jpeg' }));
  };
  send = (event) => fetch('/input', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) });
  window.ready = new Promise((r) => { es.onopen = r; });
}
function input(event) { const id = next++; sentAt.set(id, performance.now()); send({ ...event, id }); }
window.sendText = (text) => input({ type: 'text', text });
// A key with text goes as one key event. During an IME composition, the viewer sends
// nothing. At compositionend, it sends the committed text with Input.insertText.
let composing = false;
screen.addEventListener('compositionstart', () => { composing = true; });
screen.addEventListener('compositionend', (e) => { composing = false; window.sendText(e.data); });
screen.addEventListener('keydown', (e) => {
  if (composing || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  input({ type: 'key', key: e.key, code: e.code, keyCode: e.keyCode, text: e.key.length === 1 ? e.key : '' });
});
for (const kind of ['mousedown', 'mouseup']) {
  screen.addEventListener(kind, (e) => {
    screen.focus();
    const r = screen.getBoundingClientRect();
    input({ type: kind, x: (e.clientX - r.left) * ${VIEWPORT.width} / r.width, y: (e.clientY - r.top) * ${VIEWPORT.height} / r.height });
  });
}
`;

/** Maps one input event of the viewer to CDP `Input` calls on the page. */
async function dispatch(cdp, event) {
  if (event.type === 'text') return cdp.send('Input.insertText', { text: String(event.text).slice(0, 1000) });
  if (event.type === 'key') {
    const base = { key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode };
    await cdp.send('Input.dispatchKeyEvent', { type: event.text ? 'keyDown' : 'rawKeyDown', ...base, ...(event.text ? { text: event.text } : {}) });
    return cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
  if (event.type === 'mousedown' || event.type === 'mouseup') {
    return cdp.send('Input.dispatchMouseEvent', {
      type: event.type === 'mousedown' ? 'mousePressed' : 'mouseReleased',
      x: Number(event.x),
      y: Number(event.y),
      button: 'left',
      clickCount: 1,
    });
  }
}

/** The relay: the part of the core between the worker and the console. */
async function startRelay(cdp) {
  const app = Fastify();
  await app.register(websocket);
  const clients = new Set();
  let pending = [];
  let lastFrame = null;
  let frameCount = 0;

  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    // The ack first: Chromium sends the next frame only after the ack of this one.
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    frameCount += 1;
    const after = pending;
    pending = [];
    lastFrame = data;
    for (const client of clients) client(after, data);
  });
  const onInput = async (event) => {
    await dispatch(cdp, event);
    pending.push(event.id);
  };

  app.addHook('onSend', async (_request, reply) => {
    reply.header('content-security-policy', CONSOLE_CSP);
  });
  app.get('/viewer', async (_request, reply) => reply.type('text/html').send(VIEWER_HTML));
  app.get('/viewer.js', async (_request, reply) => reply.type('text/javascript').send(VIEWER_JS));
  app.get('/ws', {
    websocket: true,
    // The check of the Origin header: a browser sends it with each WebSocket, and no
    // CORS rule protects a WebSocket. A different origin gets 403 before the upgrade.
    preValidation: async (req, reply) => {
      if (req.headers.origin !== `http://${req.headers.host}`) return reply.code(403).send();
    },
  }, (socket) => {
    const client = (after, data) => {
      const meta = Buffer.from(JSON.stringify({ after }));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(meta.length);
      socket.send(Buffer.concat([head, meta, Buffer.from(data, 'base64')]));
    };
    clients.add(client);
    socket.on('message', (message) => onInput(JSON.parse(String(message))).catch(() => {}));
    socket.on('close', () => clients.delete(client));
    if (lastFrame !== null) client([], lastFrame);
  });
  app.get('/sse', (req, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    reply.raw.write(':\n\n');
    const client = (after, data) => reply.raw.write(`data: ${JSON.stringify({ after, data })}\n\n`);
    clients.add(client);
    req.raw.on('close', () => clients.delete(client));
    if (lastFrame !== null) client([], lastFrame);
  });
  app.post('/input', async (req) => {
    await onInput(req.body);
    return { ok: true };
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, url: `http://127.0.0.1:${app.server.address().port}`, frames: () => frameCount, lastFrame: () => lastFrame };
}

/** A raw upgrade request with a chosen Origin header. Returns the status of the reply. */
function upgradeStatus(url, origin) {
  return new Promise((resolve) => {
    const req = request(url, { headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', origin } });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('error', (e) => resolve(e.message));
    req.end();
  });
}

const site = await startSite();
let viewerBrowser;
try {
  await cleanup();
  const port = await freePort();
  const path = secretPath();
  await startWorker({ name: 'cast', port, path });
  const { browser } = await connectWhenReady(`ws://127.0.0.1:${port}${path}`);
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  await page.goto(`${site.origin('portal')}/typing`);
  const cdp = await context.newCDPSession(page);
  check('check 6: context.newCDPSession(page) works on a browser of chromium.connect', cdp !== undefined);
  const relay = await startRelay(cdp);
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 });

  if (manual) {
    console.log(`Open ${relay.url}/viewer?t=ws or ${relay.url}/viewer?t=sse in a browser. Press Ctrl+C to stop.`);
    await new Promise((resolve) => process.once('SIGINT', resolve));
  } else {
    // check 7: the Origin check of the WebSocket.
    check('check 7: the WebSocket refuses a different Origin with 403', (await upgradeStatus(`${relay.url}/ws`, 'http://evil.localhost')) === 403);
    check('check 7: the WebSocket accepts its own origin', (await upgradeStatus(`${relay.url}/ws`, relay.url)) === 101);

    viewerBrowser = await chromium.launch();
    info('check 6: the browser of the viewer (local) and of the worker', { viewer: viewerBrowser.version(), worker: browser.version() });
    // Two rounds of each transport. In two earlier runs, the first transport after the
    // start of the worker was slower, whichever transport it was.
    const rounds = ['ws', 'sse', 'ws', 'sse'];
    for (const [i, transport] of rounds.entries()) {
      const label = `${transport} round ${i < 2 ? 1 : 2}`;
      const viewer = await (await viewerBrowser.newContext({ viewport: VIEWPORT })).newPage();
      const violations = [];
      viewer.on('console', (message) => {
        if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
      });
      await viewer.goto(`${relay.url}/viewer?t=${transport}`);
      await viewer.evaluate(() => window.ready);
      await page.evaluate(() => {
        document.getElementById('box').value = '';
        document.getElementById('box').focus();
      });
      await sleep(500);

      // Keys: three letters and a Backspace.
      await viewer.focus('#screen');
      for (const key of ['a', 'b', 'c', 'Backspace']) {
        await viewer.keyboard.press(key);
        await sleep(100);
      }
      await sleep(300);
      check(`check 6 [${label}]: keys with Input.dispatchKeyEvent reach the page ("abc" and Backspace give "ab")`, (await page.inputValue('#box')) === 'ab', await page.inputValue('#box'));

      // Korean text with Input.insertText.
      await viewer.evaluate((text) => window.sendText(text), KOREAN);
      await sleep(500);
      const value = await page.inputValue('#box');
      check(`check 6 [${label}]: Korean text with Input.insertText reaches the page`, value === `ab${KOREAN}`, value);
      if (i === 0) {
        const frame = Buffer.from(relay.lastFrame(), 'base64');
        writeFileSync(new URL('./korean-frame.jpg', import.meta.url), frame);
        info('check 6: the last frame after the Korean text is in korean-frame.jpg', { bytes: frame.length });
      }

      // The delay: 30 key presses, and 20 clicks, each 150 ms apart.
      await viewer.evaluate(() => {
        window.delays = [];
      });
      for (let i = 0; i < 30; i += 1) {
        await viewer.keyboard.press('x');
        await sleep(150);
      }
      await sleep(500);
      const keyDelays = await viewer.evaluate(() => window.delays);
      info(`check 6 [${label}]: the time from a key event in the viewer to the next frame on its screen, ms`, stats(keyDelays));
      const clicksBefore = await page.evaluate(() => window.clicks);
      await viewer.evaluate(() => {
        window.delays = [];
      });
      for (let i = 0; i < 20; i += 1) {
        await viewer.mouse.click(900, 600);
        await sleep(150);
      }
      await sleep(500);
      const clickDelays = await viewer.evaluate(() => window.delays);
      info(`check 6 [${label}]: the time from a mouse down or a mouse up in the viewer to the next frame on its screen, ms`, stats(clickDelays));
      check(`check 6 [${label}]: each click with Input.dispatchMouseEvent reaches the page`, (await page.evaluate(() => window.clicks)) - clicksBefore === 20);

      // The frame rate: with an animation, and without a change.
      for (const animate of [true, false]) {
        await page.evaluate((on) => window.setAnimate(on), animate);
        await sleep(500);
        const before = await viewer.evaluate(() => ({ frames: window.frames_, bytes: window.bytes }));
        const t0 = performance.now();
        await sleep(5_000);
        const after = await viewer.evaluate(() => ({ frames: window.frames_, bytes: window.bytes }));
        const seconds = (performance.now() - t0) / 1000;
        const frames = after.frames - before.frames;
        info(`check 6 [${label}]: frames on the viewer ${animate ? 'with an animation' : 'with no change on the page'}`, {
          perSecond: Math.round((frames / seconds) * 10) / 10,
          meanFrameBytes: frames === 0 ? 0 : Math.round((after.bytes - before.bytes) / frames),
        });
      }
      check(`check 7 [${label}]: the viewer works under the Content-Security-Policy of the console, with no violation`, violations.length === 0, violations);
      await viewer.context().close();
    }
  }
  await cdp.send('Page.stopScreencast').catch(() => {});
  await relay.app.close();
  await browser.close();
} catch (error) {
  check('the script ends without an error', false, String(error?.stack ?? error));
} finally {
  await viewerBrowser?.close();
  await cleanup();
  await site.close();
}
process.exit(result());
