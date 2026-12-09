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
/* global document, window, DataTransfer, ClipboardEvent -- the functions of page.evaluate run in the browser. */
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
<body><canvas id="screen" width="${VIEWPORT.width}" height="${VIEWPORT.height}"></canvas><textarea id="keys" autocomplete="off"></textarea>
<script src="/viewer.js"></script></body></html>`;
const VIEWER_JS = `
const transport = new URLSearchParams(location.search).get('t');
const screen = document.getElementById('screen');
const g = screen.getContext('2d');
// The keys go to a hidden textarea, not to the canvas. An input method composes text
// only in an editable element. The policy blocks a style attribute, but not CSSOM.
const keys = document.getElementById('keys');
Object.assign(keys.style, { position: 'fixed', left: '0', top: '0', width: '1px', height: '1px', opacity: '0', border: '0', padding: '0', resize: 'none' });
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
// The CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8.
const modifiers = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
// A key goes as one key event, with its modifiers. Enter carries the text "\\r", so it
// submits a form. During an input method composition, the view sends nothing. At
// compositionend, it sends the committed text with Input.insertText.
let composing = false;
keys.addEventListener('compositionstart', () => { composing = true; });
keys.addEventListener('compositionend', (e) => { composing = false; keys.value = ''; window.sendText(e.data); });
keys.addEventListener('keydown', (e) => {
  if (composing || e.isComposing || e.keyCode === 229) return;
  // Ctrl+V or Cmd+V: the browser of the person fires paste, and the handler below sends the text.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
  e.preventDefault();
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  const text = e.key === 'Enter' ? '\\r' : plain && e.key.length === 1 ? e.key : '';
  input({ type: 'key', key: e.key, code: e.code, keyCode: e.keyCode, text, modifiers: modifiers(e) });
});
keys.addEventListener('keyup', (e) => {
  if (composing || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
});
keys.addEventListener('paste', (e) => {
  e.preventDefault();
  const text = e.clipboardData?.getData('text/plain') ?? '';
  if (text !== '') window.sendText(text);
});
const at = (e) => {
  const r = screen.getBoundingClientRect();
  return { x: (e.clientX - r.left) * ${VIEWPORT.width} / r.width, y: (e.clientY - r.top) * ${VIEWPORT.height} / r.height };
};
for (const kind of ['mousedown', 'mouseup', 'mousemove']) {
  screen.addEventListener(kind, (e) => {
    if (kind === 'mousedown') { e.preventDefault(); keys.focus(); }
    input({ type: kind, ...at(e), button: e.button, buttons: e.buttons, clickCount: e.detail, modifiers: modifiers(e) });
  });
}
screen.addEventListener('wheel', (e) => {
  e.preventDefault();
  input({ type: 'wheel', ...at(e), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiers(e) });
}, { passive: false });
screen.addEventListener('contextmenu', (e) => e.preventDefault());
`;

const BUTTONS = ['left', 'middle', 'right'];

/** Maps one input event of the viewer to CDP `Input` calls on the page. */
async function dispatch(cdp, event) {
  const modifiers = Number(event.modifiers) || 0;
  if (event.type === 'text') return cdp.send('Input.insertText', { text: String(event.text).slice(0, 1000) });
  if (event.type === 'key') {
    const base = { key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers };
    await cdp.send('Input.dispatchKeyEvent', { type: event.text ? 'keyDown' : 'rawKeyDown', ...base, ...(event.text ? { text: event.text } : {}) });
    return cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
  const point = { x: Number(event.x), y: Number(event.y), modifiers };
  if (event.type === 'wheel') {
    return cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: Number(event.deltaX) || 0, deltaY: Number(event.deltaY) || 0 });
  }
  const type = { mousedown: 'mousePressed', mouseup: 'mouseReleased', mousemove: 'mouseMoved' }[event.type];
  if (type === undefined) return;
  const pressed = event.type === 'mousemove' ? (Number(event.buttons) & 1 ? 'left' : 'none') : (BUTTONS[Number(event.button)] ?? 'left');
  return cdp.send('Input.dispatchMouseEvent', {
    type,
    ...point,
    button: pressed,
    buttons: Number(event.buttons) || 0,
    clickCount: event.type === 'mousemove' ? 0 : Math.max(1, Number(event.clickCount) || 1),
  });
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
    socket.on('message', (message) => {
      let event;
      try {
        event = JSON.parse(String(message));
      } catch {
        return;
      }
      onInput(event).catch(() => {});
    });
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
      await viewer.focus('#keys');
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

      // The other input that a login needs. Each transport does it once.
      if (i < 2) {
        const reset = (text) =>
          page.evaluate((t) => {
            const box = document.getElementById('box');
            box.value = t;
            box.focus();
            box.setSelectionRange(t.length, t.length);
          }, text);
        const selected = () => page.evaluate(() => {
          const box = document.getElementById('box');
          return box.value.slice(box.selectionStart, box.selectionEnd);
        });

        // An input method composition in the view, as CDP of the view browser emulates it.
        await reset('');
        await viewer.focus('#keys');
        const vcdp = await viewer.context().newCDPSession(viewer);
        await vcdp.send('Input.imeSetComposition', { text: '안', selectionStart: 1, selectionEnd: 1 });
        await vcdp.send('Input.imeSetComposition', { text: '안녕', selectionStart: 2, selectionEnd: 2 });
        await vcdp.send('Input.insertText', { text: '안녕' });
        await sleep(400);
        check(`check 6 [${label}]: an input method composition in the hidden textarea of the view gives its text on the page`, (await page.inputValue('#box')) === '안녕', await page.inputValue('#box'));

        // A paste in the view sends the text of the clipboard of the person.
        await viewer.evaluate(() => {
          const data = new DataTransfer();
          data.setData('text/plain', ' 붙여넣기');
          document.getElementById('keys').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await sleep(400);
        check(`check 6 [${label}]: a paste in the view reaches the page as text`, (await page.inputValue('#box')) === '안녕 붙여넣기', await page.inputValue('#box'));

        // Ctrl+A with its modifier selects the whole field.
        await viewer.keyboard.press('Control+a');
        await sleep(300);
        check(`check 6 [${label}]: Ctrl+A with the modifier bit selects the whole field`, (await selected()) === '안녕 붙여넣기', await selected());

        // Enter with the text "\r" submits the form.
        const submits = await page.evaluate(() => window.submits);
        await viewer.keyboard.press('Enter');
        await sleep(300);
        check(`check 6 [${label}]: Enter submits the form`, (await page.evaluate(() => window.submits)) === submits + 1);

        // A double click selects a word, and a drag selects text.
        await reset('hello world');
        await page.evaluate(() => document.getElementById('box').blur());
        const r = await page.evaluate(() => document.getElementById('box').getBoundingClientRect().toJSON());
        const y = r.y + r.height / 2;
        await viewer.mouse.dblclick(r.x + 30, y);
        await sleep(400);
        check(`check 6 [${label}]: a double click with clickCount 2 selects a word`, (await selected()).trim() === 'hello', await selected());
        await viewer.mouse.move(r.x + 5, y);
        await viewer.mouse.down();
        await viewer.mouse.move(r.x + 250, y, { steps: 5 });
        await viewer.mouse.up();
        await sleep(400);
        check(`check 6 [${label}]: a drag with mouseMoved selects text`, (await selected()).length >= 5, await selected());

        // The wheel scrolls the page.
        await viewer.mouse.move(640, 400);
        await viewer.mouse.wheel(0, 600);
        await sleep(500);
        const scrolled = await page.evaluate(() => window.scrollY);
        check(`check 6 [${label}]: the wheel with mouseWheel scrolls the page`, scrolled > 0, { scrollY: scrolled });
        await page.evaluate(() => window.scrollTo(0, 0));
        await reset('');
        await viewer.focus('#keys');
        await sleep(300);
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
      info(`check 6 [${label}]: the time from a mouse event (move, down or up) in the viewer to the next frame on its screen, ms`, stats(clickDelays));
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
