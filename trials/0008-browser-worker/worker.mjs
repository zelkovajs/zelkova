// Trial 0008: checks 1 to 5 and 9 of issue #407, against `run-server` in the official
// Playwright image.
//
// 1. The image, the version rule, the start time and the memory of one context.
// 2. The end of the worker process during a run.
// 3. The protection of the WebSocket of the worker.
// 4. storageState with cookies, localStorage and IndexedDB, and the allowed origins.
// 5. The block of each request to an origin that is not on the list.
// 9. A download with `download.createReadStream()`, and no copy on the worker.
//
// Run: node worker.mjs. It needs Docker and the image in lib.mjs.
/* global document, window, indexedDB -- the functions of page.evaluate run in the browser. */
import { createHash } from 'node:crypto';

import { chromium } from 'playwright-core';

import {
  PLAYWRIGHT_IMAGE,
  PLAYWRIGHT_VERSION,
  PREFIX,
  check,
  cleanup,
  connectWhenReady,
  docker,
  failureOf,
  firstLine,
  freePort,
  info,
  memoryMiB,
  result,
  secretPath,
  startWorker,
} from './lib.mjs';
import { proxyPassword } from './filter-proxy.mjs';
import { DOWNLOAD_SHA256, OTP, PASSWORD, USER, startSite } from './site.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Logs in on the portal in a new page of the context. */
async function logIn(context, site) {
  const page = await context.newPage();
  await page.goto(`${site.origin('portal')}/login`);
  await page.fill('#user', USER);
  await page.fill('#password', PASSWORD);
  await page.fill('#otp', OTP);
  await page.click('#submit');
  await page.waitForSelector('body[data-stored="yes"]', { state: 'attached' });
  return page;
}

/** True if the cookie domain matches one of the hosts, by the domain-match rule of RFC 6265. */
function cookieAllowed(cookie, hosts) {
  const domain = cookie.domain.replace(/^\./, '');
  return hosts.some((host) => host === domain || (cookie.domain.startsWith('.') && host.endsWith(`.${domain}`)));
}

/** Keeps only the state of the allowed origins. Check 4 records this rule. */
export function keepAllowed(state, allowedOrigins) {
  const hosts = allowedOrigins.map((origin) => new URL(origin).hostname);
  // `new URL().origin` drops a trailing slash and a default port, as the state does.
  const origins = allowedOrigins.map((origin) => new URL(origin).origin);
  return {
    cookies: state.cookies.filter((cookie) => cookieAllowed(cookie, hosts)),
    origins: state.origins.filter((entry) => origins.includes(entry.origin)),
  };
}

const site = await startSite();
const unhandled = [];
process.on('unhandledRejection', (error) => unhandled.push(firstLine(error)));

try {
  await cleanup();
  const imageBytes = Number(await docker('image', 'inspect', PLAYWRIGHT_IMAGE, '--format', '{{.Size}}'));
  info('check 1: the image', { image: PLAYWRIGHT_IMAGE, bytes: imageBytes, client: `playwright-core ${PLAYWRIGHT_VERSION}` });

  // ---- Check 1: the start time with playwright-core installed in the image (a read-only mount here).
  const startTimes = [];
  for (let i = 1; i <= 3; i += 1) {
    const port = await freePort();
    const path = secretPath();
    const t0 = performance.now();
    const worker = await startWorker({ name: `start-${i}`, port, path });
    const { browser } = await connectWhenReady(`ws://127.0.0.1:${port}${path}`);
    startTimes.push(Math.round(performance.now() - t0));
    if (i === 1) info('check 1: the browser of the worker', { version: browser.version() });
    await browser.close();
    await docker('rm', '-f', worker.name);
  }
  info('check 1: the time from docker run to the first connect, playwright-core installed, ms', { runs: startTimes });

  // ---- Check 1: the start time with npx, as the Playwright documentation shows. It downloads the package.
  {
    const port = await freePort();
    const path = secretPath();
    const t0 = performance.now();
    const worker = await startWorker({ name: 'npx', port, path, command: 'npx' });
    const { browser } = await connectWhenReady(`ws://127.0.0.1:${port}${path}`, { limitMs: 180_000 });
    info('check 1: the time from docker run to the first connect, npx -y playwright-core, ms', { ms: Math.round(performance.now() - t0) });
    await browser.close();
    await docker('rm', '-f', worker.name);
  }

  // ---- Check 1: the version rule between the client and the server.
  for (const serverVersion of ['1.65.2', '1.64.1']) {
    const port = await freePort();
    const path = secretPath();
    const worker = await startWorker({ name: `version-${serverVersion}`, port, path, command: 'npx', serverVersion });
    // Wait until the server listens: a raw HTTP request to the port answers.
    const until = Date.now() + 180_000;
    while (Date.now() < until && (await fetch(`http://127.0.0.1:${port}/`).then(() => false, () => true))) await sleep(300);
    const error = await failureOf(async () => {
      const browser = await chromium.connect(`ws://127.0.0.1:${port}${path}`, { timeout: 30_000 });
      const page = await browser.newPage();
      await page.goto(`${site.origin('portal')}/`);
      await browser.close();
    });
    const sameMinor = serverVersion.startsWith(PLAYWRIGHT_VERSION.split('.').slice(0, 2).join('.'));
    check(
      `check 1: client ${PLAYWRIGHT_VERSION} and server ${serverVersion} ${sameMinor ? 'work' : 'fail'} (the rule: the same major and minor version)`,
      sameMinor ? error === null : /version mismatch/i.test(String(error?.message)),
      error === null ? 'connected and loaded a page' : String(error.message).replace(/\s+/g, ' ').slice(0, 300),
    );
    await docker('rm', '-f', worker.name);
  }

  // ---- Check 1: the memory. One worker for the rest of the checks.
  const port = await freePort();
  const path = secretPath();
  const endpoint = `ws://127.0.0.1:${port}${path}`;
  const proxyPort = await freePort();
  const proxySecret = secretPath().slice(1);
  const worker = await startWorker({ name: 'main', port, path, proxy: { port: proxyPort, secret: proxySecret } });
  await connectWhenReady(endpoint).then(({ browser }) => browser.close());
  await sleep(1_000);
  const memory = { serverOnly: await memoryMiB(worker.name) };
  const browser = await chromium.connect(endpoint);
  memory.afterConnect = await memoryMiB(worker.name);
  const one = await browser.newContext();
  await logIn(one, site);
  await sleep(500);
  memory.oneContext = await memoryMiB(worker.name);
  const more = [];
  for (let i = 0; i < 4; i += 1) {
    const context = await browser.newContext();
    await logIn(context, site);
    more.push(context);
  }
  await sleep(500);
  memory.fiveContexts = await memoryMiB(worker.name);
  const processes = await docker('exec', worker.name, 'ps', '-eo', 'rss=,comm=');
  const rss = {};
  for (const line of processes.split('\n')) {
    const [kb, comm] = line.trim().split(/\s+/);
    rss[comm] = (rss[comm] ?? 0) + Math.round(Number(kb) / 1024);
  }
  info('check 1: the RSS of the processes in the worker with five contexts, MiB by command (the node lines are run-server and the filter proxy of check 5)', rss);
  for (const context of more) await context.close();
  await sleep(1_000);
  memory.afterCloseOfFour = await memoryMiB(worker.name);
  info('check 1: the memory of the worker container, MiB (docker stats)', memory);
  info('check 1: the memory of one context with one page of the test site, MiB', {
    first: memory.oneContext - memory.afterConnect,
    meanOfNextFour: Math.round((memory.fiveContexts - memory.oneContext) / 4),
  });
  await one.close();

  // ---- Check 2: the end of the worker process during a run.
  {
    const p2 = await freePort();
    const path2 = secretPath();
    const w2 = await startWorker({ name: 'kill', port: p2, path: path2 });
    const { browser: b2 } = await connectWhenReady(`ws://127.0.0.1:${p2}${path2}`);
    let disconnected = false;
    b2.on('disconnected', () => {
      disconnected = true;
    });
    const page = await (await b2.newContext()).newPage();
    const pending = failureOf(() => page.goto(`${site.origin('portal')}/slow`, { timeout: 60_000 }));
    await sleep(1_000);
    const t0 = performance.now();
    await docker('kill', w2.name);
    const error = await pending;
    const ms = Math.round(performance.now() - t0);
    check('check 2: the operation in progress fails at once when the worker ends', error !== null && ms < 10_000, { ms, error: firstLine(error) });
    check('check 2: the browser reports disconnected', disconnected && !b2.isConnected());
    const later = await failureOf(() => b2.newContext());
    check('check 2: a later call on the old browser fails', later !== null, firstLine(later));
    const t1 = performance.now();
    const refused = await failureOf(() => chromium.connect(`ws://127.0.0.1:${p2}${path2}`, { timeout: 5_000 }));
    check('check 2: a new connect to the stopped worker fails', refused !== null, {
      ms: Math.round(performance.now() - t1),
      error: firstLine(refused),
    });
    check('check 2: the process continues, and no promise rejection is unhandled', unhandled.length === 0, unhandled);
  }

  // ---- Check 3: the protection of the WebSocket of the worker.
  {
    const wrongPath = await failureOf(() => chromium.connect(`ws://127.0.0.1:${port}/wrong`, { timeout: 5_000 }));
    check('check 3: a connect with a different path fails', wrongPath !== null, firstLine(wrongPath));
    const rootPath = await failureOf(() => chromium.connect(`ws://127.0.0.1:${port}/`, { timeout: 5_000 }));
    check('check 3: a connect to / fails', rootPath !== null, firstLine(rootPath));
    const status = await fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.status, (e) => e.message);
    info('check 3: a plain HTTP GET of the secret path', { status });

    // run-server tells its path to each client that asks, and it prints it.
    const json = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.text(), (e) => e.message);
    check('check 3: run-server answers GET /json with its secret path, so the path is not a secret', json.includes(path), { reply: json.replace(path.slice(9), '…') });
    const logs = await docker('logs', worker.name);
    check('check 3: run-server prints its URL with the secret path to stdout', logs.includes(path));

    // The gate: run-server on 127.0.0.1 of the container, and gate.mjs on the network port.
    const gatePort = await freePort();
    const gateSecret = secretPath().slice(1);
    const gated = await startWorker({ name: 'gate', port: gatePort, path: '/', gate: { innerPort: await freePort(), secret: gateSecret } });
    const auth = { headers: { authorization: `Bearer ${gateSecret}` } };
    const { browser: bg } = await connectWhenReady(`ws://127.0.0.1:${gatePort}/`, { options: auth });
    const gp = await bg.newPage();
    await gp.goto(`${site.origin('portal')}/`);
    check('check 3: gate: a connect with the secret in the Authorization header works', (await gp.textContent('#status')) === 'Logged out');
    await bg.close();
    const noSecret = await failureOf(() => chromium.connect(`ws://127.0.0.1:${gatePort}/`, { timeout: 5_000 }));
    check('check 3: gate: a connect without the secret fails', noSecret !== null, firstLine(noSecret));
    const wrongSecret = await failureOf(() => chromium.connect(`ws://127.0.0.1:${gatePort}/`, { timeout: 5_000, headers: { authorization: 'Bearer guess' } }));
    check('check 3: gate: a connect with a wrong secret fails', wrongSecret !== null, firstLine(wrongSecret));
    const gateJson = await fetch(`http://127.0.0.1:${gatePort}/json`).then((r) => r.status, (e) => e.message);
    check('check 3: gate: GET /json gets 404', gateJson === 404, { status: gateJson });
    const gateLogs = await docker('logs', gated.name);
    check('check 3: gate: the stdout of the worker holds no secret', !gateLogs.includes(gateSecret), gateLogs.split('\n'));
    await docker('rm', '-f', gated.name);

    // Without --unsafe, run-server drops the launch options args and executablePath of a client.
    const b3 = await chromium.connect(endpoint, {
      headers: { 'x-playwright-launch-options': JSON.stringify({ args: ['--remote-debugging-port=9333', '--remote-debugging-address=0.0.0.0'] }) },
    });
    const page = await b3.newPage();
    await page.goto(`${site.origin('portal')}/`);
    const opened = await fetch('http://127.0.0.1:9333/json/version').then(() => true, () => false);
    check('check 3: run-server without --unsafe ignores the args of a client (no debug port opens)', !opened);
    await b3.close();

    // A private network: an internal Docker network, no published port, and the gate.
    await docker('network', 'create', '--internal', `${PREFIX}-net`);
    const wp = await startWorker({ name: 'private', network: `${PREFIX}-net`, port: 3000, path: '/', gate: { innerPort: 3001, secret: gateSecret } });
    const ip = await docker('inspect', wp.name, '--format', `{{(index .NetworkSettings.Networks "${PREFIX}-net").IPAddress}}`);
    // Wait until the gate and the server listen inside the container.
    const until = Date.now() + 60_000;
    let fromHost = false;
    while (Date.now() < until && !fromHost) {
      fromHost = await chromium.connect(`ws://${ip}:3000/`, { timeout: 3_000, ...auth }).then(
        async (b) => (await b.close(), true),
        () => false,
      );
      if (!fromHost) await sleep(500);
    }
    check('check 3: a process on the Docker host reaches the container address on the internal network, and gets a browser with the secret', fromHost);
    const hostNoSecret = await failureOf(() => chromium.connect(`ws://${ip}:3000/`, { timeout: 5_000 }));
    check('check 3: a process on the Docker host without the secret does not get a browser', hostNoSecret !== null, firstLine(hostNoSecret));
    const probe = (network) =>
      docker(
        'run', '--rm', '--network', network, '--name', `${PREFIX}-probe-${network.replace(/\W/g, '')}`, PLAYWRIGHT_IMAGE,
        'node', '-e',
        `require('net').connect(3000, '${ip}').on('connect', () => { console.log('open'); process.exit(0); }).on('error', (e) => { console.log(e.code); process.exit(0); }).setTimeout(3000, () => { console.log('timeout'); process.exit(0); });`,
      );
    const sameNetwork = await probe(`${PREFIX}-net`);
    const defaultBridge = await probe('bridge');
    check('check 3: a container on the same internal network reaches the worker', sameNetwork === 'open', sameNetwork);
    check('check 3: a container on the default bridge does not reach the worker', defaultBridge !== 'open', defaultBridge);
    await docker('rm', '-f', wp.name);
  }

  // ---- Check 4: storageState with cookies, localStorage and IndexedDB.
  {
    const allowed = [site.origin('portal')];
    const context = await browser.newContext();
    const page = await logIn(context, site);
    await page.goto(`${site.origin('other')}/`);
    await page.waitForFunction(() => localStorage.getItem('tracker') === '1');
    const plain = await context.storageState();
    const full = await context.storageState({ indexedDB: true });
    await context.close();
    const portal = full.origins.find((entry) => entry.origin === site.origin('portal'));
    check('check 4: the state holds the HttpOnly cookie', full.cookies.some((c) => c.name === 'sid' && c.httpOnly), full.cookies.map((c) => `${c.name}@${c.domain}`));
    check('check 4: the state holds localStorage', portal?.localStorage.some((e) => e.name === 'portal-pref') === true);
    check('check 4: the state holds IndexedDB only with { indexedDB: true }', portal?.indexedDB?.[0]?.name === 'portal-db' && plain.origins.every((o) => o.indexedDB === undefined));
    const kept = keepAllowed(full, allowed);
    info('check 4: the size of the state, bytes of JSON', {
      withoutIndexedDB: JSON.stringify(plain).length,
      withIndexedDB: JSON.stringify(full).length,
      allowedOriginsOnly: JSON.stringify(kept).length,
    });
    check('check 4: the filter removes the cookie and the localStorage of other.localhost', !kept.cookies.some((c) => c.name === 'tracker') && kept.origins.length === 1, {
      before: full.cookies.map((c) => c.name),
      after: kept.cookies.map((c) => c.name),
    });
    info('check 4: a cookie names a host, not a port', { domain: full.cookies.find((c) => c.name === 'sid')?.domain });

    // Load the state into a new context on a new connection, as a different instance would.
    const b4 = await chromium.connect(endpoint);
    const restored = await b4.newContext({ storageState: kept });
    const p4 = await restored.newPage();
    await p4.goto(`${site.origin('portal')}/`);
    check('check 4: the loaded cookie logs the new context in', (await p4.textContent('#status')) === `Logged in as ${USER}`);
    check('check 4: the loaded localStorage is there', (await p4.evaluate(() => localStorage.getItem('portal-pref'))) === JSON.stringify({ lang: 'ko', rows: 50 }));
    const idb = await p4.evaluate(
      () =>
        new Promise((resolve) => {
          const open = indexedDB.open('portal-db');
          open.onsuccess = () => {
            const get = open.result.transaction('tokens').objectStore('tokens').get('refresh');
            get.onsuccess = () => resolve(get.result?.value ?? null);
            get.onerror = () => resolve(null);
          };
          open.onerror = () => resolve(null);
        }),
    );
    check('check 4: the loaded IndexedDB record is there', idb === 'idb-refresh-token', idb);
    const after = await restored.storageState({ indexedDB: true });
    check('check 4: the new context has no cookie of other.localhost', !after.cookies.some((c) => c.name === 'tracker'));
    await b4.close();
  }

  // ---- Check 5: the block of each request to an origin that is not on the list.
  {
    const portal = site.origin('portal');
    const sso = site.origin('sso');
    const other = site.origin('other');

    // 5a. context.route alone: Playwright calls the handler only for the first URL of a redirect.
    site.otherHits.length = 0;
    const routed = await browser.newContext();
    const routeBlocked = [];
    await routed.route('**/*', (route) => {
      const url = route.request().url();
      if (new URL(url).origin === portal) return route.continue();
      routeBlocked.push(url);
      return route.abort('blockedbyclient');
    });
    let page = await routed.newPage();
    await page.goto(`${portal}/redirect-out`).catch(() => {});
    page = await routed.newPage();
    await page.goto(`${portal}/img-bounce`);
    await sleep(500);
    check('check 5: context.route alone does not stop the second hop of a redirect (a navigation and an image)', site.otherHits.includes('/landing') && site.otherHits.includes('/pixel.png'), {
      otherHits: site.otherHits,
      blockedByRoute: routeBlocked,
    });
    site.otherHits.length = 0;
    page = await routed.newPage();
    await page.goto(`${portal}/ws-page`);
    await page.waitForFunction(() => Object.keys(JSON.parse(document.body.dataset.ws ?? '{}')).length === 2);
    check('check 5: context.route alone does not stop a WebSocket', site.otherHits.includes('/ws'), await page.getAttribute('body', 'data-ws'));
    await routed.close();

    // 5b. A CDP Fetch session on the page sees each hop of a redirect.
    site.otherHits.length = 0;
    const fetchContext = await browser.newContext();
    const cdpSeen = [];
    for (const path of ['/redirect-out', '/img-bounce']) {
      const p = await fetchContext.newPage();
      const cdp = await fetchContext.newCDPSession(p);
      cdp.on('Fetch.requestPaused', (event) => {
        cdpSeen.push(event.request.url);
        const ok = new URL(event.request.url).origin === portal;
        cdp.send(ok ? 'Fetch.continueRequest' : 'Fetch.failRequest', ok ? { requestId: event.requestId } : { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      });
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      await p.goto(`${portal}${path}`).catch(() => {});
      await sleep(300);
    }
    check('check 5: a CDP Fetch session on the page stops each hop of a redirect', site.otherHits.length === 0 && cdpSeen.some((u) => u.startsWith(other)), {
      seen: cdpSeen.map((u) => new URL(u).host + new URL(u).pathname),
    });
    await fetchContext.close();

    // 5c. The filter proxy of the worker, one list for each context.
    const newGuarded = async (allowedOrigins, options = {}) => {
      const username = Buffer.from(JSON.stringify(allowedOrigins)).toString('base64url');
      const context = await browser.newContext({
        ...options,
        // `<-loopback>` sends the loopback hosts through the proxy too. Without it,
        // Chromium sends them direct, and a page reaches each port of the worker.
        proxy: { server: `http://127.0.0.1:${proxyPort}`, bypass: '<-loopback>', username, password: proxyPassword(username, proxySecret) },
      });
      return { context, page: await context.newPage() };
    };
    const blockedLines = async () => (await docker('logs', worker.name)).split('\n').filter((l) => l.startsWith('blocked'));

    site.otherHits.length = 0;
    let g = await newGuarded([portal]);
    const redirect = await g.page.goto(`${portal}/redirect-out`).then((r) => r?.status(), (e) => firstLine(e));
    check('check 5: proxy: a redirect to a different origin gets no request through', !site.otherHits.includes('/landing'), { result: redirect, url: g.page.url() });
    g.page = await g.context.newPage();
    await g.page.goto(`${portal}/img-bounce`);
    await g.page.goto(`${portal}/img-out`);
    await g.page.goto(`${portal}/fetch-out`);
    await g.page.waitForSelector('body[data-result]', { state: 'attached' });
    check('check 5: proxy: an image, an image behind a redirect and a fetch get no request through to a different origin', site.otherHits.length === 0, {
      otherHits: site.otherHits,
      fetch: await g.page.getAttribute('body', 'data-result'),
    });
    const nav = await g.page.goto(`${other}/`).then((r) => r?.status(), (e) => firstLine(e));
    check('check 5: proxy: a navigation to a different origin gets the 403 of the proxy, not the page', site.otherHits.length === 0, { result: nav });
    // A popup that a link opens.
    g.page = await g.context.newPage();
    await g.page.goto(`${portal}/`);
    const [popup] = await Promise.all([
      g.context.waitForEvent('page'),
      g.page.evaluate((url) => window.open(url, '_blank'), `${portal}/redirect-out`),
    ]);
    await popup.waitForLoadState().catch(() => {});
    check('check 5: proxy: a popup with a redirect to a different origin gets no request through', !site.otherHits.includes('/landing'), popup.url());
    // A page that asks for a port of the worker itself on 127.0.0.1.
    const loopback = await g.page.evaluate(
      (url) => fetch(url).then((r) => r.status, (e) => `error ${e.message}`),
      `http://127.0.0.1:${port}/`,
    );
    // A cross-origin fetch fails in each case, so the page result alone proves nothing.
    // The blocked line shows that the request went to the proxy, not straight to the port.
    const loopbackLine = `blocked GET http://127.0.0.1:${port}`;
    await sleep(500); // docker logs can lag behind the process.
    check('check 5: proxy with <-loopback>: the proxy blocks a request of a page to a port on 127.0.0.1 of the worker', (await blockedLines()).includes(loopbackLine), { result: loopback, expected: loopbackLine });
    await g.context.close();

    // A login through a second origin.
    site.ssoHits.length = 0;
    g = await newGuarded([portal]);
    await g.page.goto(`${portal}/sso-start`).catch(() => {});
    check('check 5: proxy: a login through sso.localhost fails when sso.localhost is not on the list', site.ssoHits.length === 0 && !(await g.page.content()).includes('Logged in'));
    await g.context.close();
    g = await newGuarded([portal, sso]);
    await g.page.goto(`${portal}/sso-start`);
    check('check 5: proxy: the same login works when the list has both origins', (await g.page.textContent('#status')) === `Logged in as ${USER}`);
    info('check 5: the cookies after a login through two origins', (await g.context.storageState()).cookies.map((c) => `${c.name}@${c.domain}`));
    await g.context.close();

    // A service worker, with the default serviceWorkers 'allow'.
    site.otherHits.length = 0;
    g = await newGuarded([portal]);
    await g.page.goto(`${portal}/sw-page`);
    await g.page.waitForSelector('body[data-sw]', { state: 'attached' });
    const swState = await g.page.getAttribute('body', 'data-sw');
    // The 403 of the proxy is an opaque reply to a no-cors fetch, so `swProbe` does not
    // show the block. A new blocked line in the proxy log shows that the fetch went to it.
    const otherBlocked = async () => (await blockedLines()).filter((l) => l === `blocked GET ${other}`).length;
    const blockedBefore = await otherBlocked();
    const swProbe = swState === 'ready' ? await g.page.evaluate(() => fetch('/sw-probe').then((r) => r.text())) : null;
    await sleep(500); // docker logs can lag behind the process.
    const blockedAfter = await otherBlocked();
    check('check 5: proxy: the proxy blocks the fetch of a service worker to a different origin', swState === 'ready' && swProbe !== null && blockedAfter > blockedBefore && !site.otherHits.includes('/sw-hit'), {
      swProbe,
      blockedBefore,
      blockedAfter,
    });
    await g.context.close();
    g = await newGuarded([portal], { serviceWorkers: 'block' });
    await g.page.goto(`${portal}/sw-page`);
    await sleep(1_000);
    info('check 5: with serviceWorkers block, the registration', { state: await g.page.getAttribute('body', 'data-sw') });
    await g.context.close();

    // A WebSocket to the same origin and to a different origin.
    site.otherHits.length = 0;
    g = await newGuarded([portal]);
    await g.page.goto(`${portal}/ws-page`);
    await g.page.waitForFunction(() => Object.keys(JSON.parse(document.body.dataset.ws ?? '{}')).length === 2);
    const ws = JSON.parse(await g.page.getAttribute('body', 'data-ws'));
    check('check 5: proxy: the WebSocket to the same origin works, and the one to a different origin never connects', ws.same === 'message hello' && ws.other === 'error' && !site.otherHits.includes('/ws'), ws);
    await g.context.close();

    // A wrong password: the proxy refuses each request.
    const wrong = await browser.newContext({ proxy: { server: `http://127.0.0.1:${proxyPort}`, bypass: '<-loopback>', username: Buffer.from(JSON.stringify([other])).toString('base64url'), password: 'guess' } });
    const wp = await wrong.newPage();
    const wrongResult = await wp.goto(`${other}/`).then((r) => r?.status(), (e) => firstLine(e));
    check('check 5: proxy: a list without the right password gets no request through', site.otherHits.length === 0, { result: wrongResult });
    await wrong.close();
    info('check 5: the lines of the proxy log', (await blockedLines()).slice(0, 12));
  }

  // ---- Check 9: a download from the remote browser.
  {
    const artifacts = async () =>
      docker('exec', worker.name, 'sh', '-c', 'find /tmp -path "*playwright-artifacts*" -type f 2>/dev/null | wc -l').then(Number);
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    await page.goto(`${site.origin('portal')}/download-page`);
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#dl')]);
    const pathError = await failureOf(() => download.path());
    info('check 9: download.path() on a remote browser', { error: firstLine(pathError) });
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of await download.createReadStream()) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    check('check 9: createReadStream gives the bytes of the file', hash.digest('hex') === DOWNLOAD_SHA256, { bytes, name: download.suggestedFilename() });
    const before = await artifacts();
    await download.delete();
    const after = await artifacts();
    check('check 9: the worker holds the file before download.delete() and no file after it', before >= 1 && after === 0, { before, after });

    // A size limit: read only the first part, stop the stream, and delete.
    const [second] = await Promise.all([page.waitForEvent('download'), page.click('#dl')]);
    const stream = await second.createReadStream();
    let read = 0;
    const chunks = [];
    for await (const chunk of stream) {
      read += chunk.length;
      chunks.push(chunk.length);
      if (read >= 64 * 1024) break;
    }
    await second.delete();
    check('check 9: a stream that stops at a size limit, then delete(), leaves no file', (await artifacts()) === 0, { read, chunks });

    // A download without delete(): the context close removes it.
    await Promise.all([page.waitForEvent('download'), page.click('#dl')]);
    const kept = await artifacts();
    await context.close();
    check('check 9: context.close() removes a download that nobody deleted', kept >= 1 && (await artifacts()) === 0, { beforeClose: kept });
  }

  await browser.close();
} catch (error) {
  check('the script ends without an error', false, String(error?.stack ?? error));
} finally {
  await cleanup();
  await site.close();
}
process.exit(result());
