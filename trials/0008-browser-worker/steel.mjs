// Trial 0008: check 10 of issue #407. Steel Browser beside `run-server`: the session
// API, the live view, the image size, and the same login, state and download as
// worker.mjs.
//
// Steel Browser runs on a Docker bridge network, and its ports bind 127.0.0.1 of the
// host only. Its browser reaches the test site through `host.docker.internal`, so the
// test site of this script listens on the address of the Docker bridge.
//
// Run: node steel.mjs. It needs Docker and the image `ghcr.io/steel-dev/steel-browser`.
import { createHash } from 'node:crypto';

import { chromium } from 'playwright-core';

import { PREFIX, check, cleanup, docker, failureOf, firstLine, freePort, info, memoryMiB, result } from './lib.mjs';
import { DOWNLOAD_SHA256, OTP, PASSWORD, USER, startSite } from './site.mjs';

const STEEL_IMAGE = 'ghcr.io/steel-dev/steel-browser:latest';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const gateway = await docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}');
const site = await startSite({ host: gateway, name: 'host.docker.internal' });
const portal = site.origin('portal');
let browser;
try {
  await cleanup();
  const inspect = JSON.parse(await docker('image', 'inspect', STEEL_IMAGE))[0];
  const version = await docker('run', '--rm', '--entrypoint', 'sh', STEEL_IMAGE, '-c',
    `node -p "require('/app/api/package.json').version + ' ' + require('/app/package.json').license"; chromium --version`);
  info('check 10: the Steel image', { image: STEEL_IMAGE, digest: inspect.RepoDigests?.[0], created: inspect.Created, bytes: inspect.Size, user: inspect.Config.User || 'root', version: version.split('\n') });

  const apiPort = await freePort();
  const cdpPort = await freePort();
  const t0 = performance.now();
  await docker(
    'run', '-d', '--rm', '--init', '--name', `${PREFIX}-steel`, '--memory', '2g', '--shm-size', '1g',
    '--add-host', 'host.docker.internal:host-gateway',
    '-p', `127.0.0.1:${apiPort}:3000`, '-p', `127.0.0.1:${cdpPort}:9223`,
    '-e', `DOMAIN=127.0.0.1:${apiPort}`, '-e', `CDP_DOMAIN=127.0.0.1:${cdpPort}`,
    STEEL_IMAGE,
  );
  const api = `http://127.0.0.1:${apiPort}`;
  const until = Date.now() + 120_000;
  while (Date.now() < until && !(await fetch(`${api}/v1/health`).then((r) => r.ok, () => false))) await sleep(200);
  info('check 10: the time from docker run to /v1/health ok, ms', { ms: Math.round(performance.now() - t0) });
  info('check 10: the memory of the Steel container, idle, MiB', { idle: await memoryMiB(`${PREFIX}-steel`) });

  // The session API.
  const t1 = performance.now();
  const session = await fetch(`${api}/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
  info('check 10: POST /v1/sessions with no credential', {
    ms: Math.round(performance.now() - t1),
    keys: Object.keys(session),
    websocketUrl: session.websocketUrl,
    sessionViewerUrl: session.sessionViewerUrl,
    debugUrl: session.debugUrl,
  });
  check('check 10: the Steel API accepts a request with no API key', typeof session.id === 'string');
  const list = await fetch(`${api}/v1/sessions`).then((r) => r.json());
  info('check 10: GET /v1/sessions', { count: (list.sessions ?? list).length ?? null });

  // A connect over CDP, a login, the state and a download.
  const t2 = performance.now();
  // The websocketUrl of the session is the API port: Steel relays CDP there.
  browser = await chromium.connectOverCDP(session.websocketUrl);
  info('check 10: chromium.connectOverCDP', { ms: Math.round(performance.now() - t2), version: browser.version(), contexts: browser.contexts().length });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.goto(`${portal}/login`);
  await page.fill('#user', USER);
  await page.fill('#password', PASSWORD);
  await page.fill('#otp', OTP);
  await page.click('#submit');
  await page.waitForSelector('body[data-stored="yes"]', { state: 'attached' });
  const state = await context.storageState({ indexedDB: true });
  check('check 10: storageState over CDP holds the cookie, localStorage and IndexedDB', state.cookies.some((c) => c.name === 'sid') && state.origins[0]?.indexedDB?.length === 1);
  info('check 10: what a page sees in the Steel browser', await page.evaluate(() => ({ webdriver: navigator.webdriver, userAgent: navigator.userAgent, languages: navigator.languages })));
  info('check 10: the memory of the Steel container with one session and one page, MiB', { used: await memoryMiB(`${PREFIX}-steel`) });

  await page.goto(`${portal}/download-page`);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#dl')]);
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = await failureOf(async () => {
    for await (const chunk of await download.createReadStream()) {
      hash.update(chunk);
      bytes += chunk.length;
    }
  });
  const failure = stream === null ? await download.failure() : firstLine(stream);
  // A finding, not a goal: over CDP to Steel, the stream of Playwright is empty.
  const same = hash.digest('hex') === DOWNLOAD_SHA256;
  check('check 10: createReadStream of a download over CDP to Steel gives 0 bytes', bytes === 0 && !same, { bytes, failure });
  await sleep(1_000);
  const files = await fetch(`${api}/v1/sessions/${session.id}/files`).then((r) => r.json(), (e) => ({ error: e.message }));
  info('check 10: GET /v1/sessions/{id}/files after the download', files);
  await download.delete().catch(() => {});

  // The live view: Steel serves a page for each session, with no credential.
  for (const [name, url] of [['sessionViewerUrl', session.sessionViewerUrl], ['debugUrl', session.debugUrl]]) {
    const target = String(url).replace(/^https?:\/\/[^/]+/, api);
    const reply = await fetch(target).then((r) => ({ status: r.status, type: r.headers.get('content-type') }), (e) => ({ error: e.message }));
    info(`check 10: the live view ${name} with no credential`, { url: target.replace(api, ''), ...reply });
  }

  // A second session while the first one is live.
  const second = await fetch(`${api}/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
  await sleep(1_000);
  const firstPage = await page.goto(`${portal}/`).then(() => 'works', (e) => firstLine(e));
  const sessions = await fetch(`${api}/v1/sessions`).then((r) => r.json());
  info('check 10: a second POST /v1/sessions while the first one is live', {
    secondId: second.id === session.id ? 'the same ID' : 'a new ID',
    firstBrowserConnected: browser.isConnected(),
    firstPage,
    live: (sessions.sessions ?? sessions).filter?.((s) => s.status === 'live').length,
  });
  await fetch(`${api}/v1/sessions/${second.id}/release`, { method: 'POST' }).catch(() => {});
} catch (error) {
  check('the script ends without an error', false, String(error?.stack ?? error));
} finally {
  await browser?.close().catch(() => {});
  await cleanup();
  await site.close();
}
process.exit(result());
