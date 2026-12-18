// The browser worker of `@zelkovajs/adapter-browser`. SPECS.md, section "Browser
// connections", part 4, and decision record 0008, checks 3 and 5, state its rules.
//
// One process runs three parts:
//
// - Playwright `run-server` on 127.0.0.1, without `--unsafe`.
// - The gate on the network port. It passes on only a WebSocket upgrade with the
//   header `Authorization: Bearer <secret>`. It sets the browser and the launch
//   options itself, so a client cannot choose them.
// - The filter proxy on 127.0.0.1. Each browser context sends each request through it.
//   The proxy user name is the list of the allowed origins as base64url JSON. The
//   password is an HMAC-SHA256 of the user name with the worker secret.
//
// The Dockerfile beside this file runs it. A local run needs `playwright-core` and its
// Chromium. No output line holds the secret.
//
// In the image, the worker starts as root (#765). It starts run-server, and so each
// Chromium, as the browser user. Then it becomes the gate user. So a browser process
// cannot read the worker secret.
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';

const SECRET_VARIABLE = 'ZELKOVA_BROWSER_WORKER_SECRET';
const secret = process.env[SECRET_VARIABLE] ?? '';
// The browser and the run-server process do not get the secret.
delete process.env[SECRET_VARIABLE];

const host = process.env.ZELKOVA_WORKER_HOST || '0.0.0.0';
const port = Number(process.env.ZELKOVA_WORKER_PORT || 3000);
const proxyPort = Number(process.env.ZELKOVA_WORKER_PROXY_PORT || 3128);
const serverPort = Number(process.env.ZELKOVA_WORKER_SERVER_PORT || 3001);
// The user IDs of the Dockerfile. Only the worker of the image changes its user. A
// local worker, also one that runs as root, keeps its user.
const BROWSER_USER = { uid: 1001, gid: 1001, home: '/home/pwuser' };
const GATE_USER = { uid: 1002, gid: 1002 };
const inImage = import.meta.url === 'file:///opt/zelkova-worker/worker.mjs';
const asRoot = inImage && process.getuid?.() === 0;

// The gate sets these launch options for each browser. `channel: 'chromium'` starts the
// full Chromium in its new headless mode. That build reads the policy file of the
// Dockerfile, with the WebRTC policy. The headless shell does not read it.
const LAUNCH_OPTIONS = JSON.stringify({ channel: 'chromium', headless: true });
// The gate removes these request headers. It sets the browser and the launch options
// itself. `x-playwright-proxy` would send the network of the browser through the client.
const DROPPED_HEADERS = new Set(['authorization', 'host', 'x-playwright-browser', 'x-playwright-launch-options', 'x-playwright-proxy']);

const log = (line) => process.stdout.write(`${line}\n`);

if (!/^[0-9a-f]{64}$/i.test(secret)) {
  process.stderr.write(`The variable ${SECRET_VARIABLE} must hold 32 random bytes as hex (64 characters). Make one with: openssl rand -hex 32\n`);
  process.exit(2);
}

/** True if the header holds the worker secret. The compare takes the same time for each wrong value. */
function hasSecret(header) {
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(String(header ?? ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** `host:port`, with the default port of the scheme. CONNECT always names the port. */
function hostPort(url) {
  const parsed = new URL(url);
  const defaultPort = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? '443' : '80';
  return `${parsed.hostname}:${parsed.port || defaultPort}`;
}

/** The allowed `host:port` values of a proxy request, or null if the credentials are wrong. */
function allowedHosts(header) {
  const [scheme, value] = String(header ?? '').split(' ');
  if (scheme !== 'Basic' || value === undefined) return null;
  const text = Buffer.from(value, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  if (colon < 0) return null;
  const user = text.slice(0, colon);
  const given = Buffer.from(text.slice(colon + 1));
  const expected = Buffer.from(createHmac('sha256', secret).update(user).digest('base64url'));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const origins = JSON.parse(Buffer.from(user, 'base64url').toString('utf8'));
    return Array.isArray(origins) ? new Set(origins.map(hostPort)) : null;
  } catch {
    return null;
  }
}

/** The address to connect to. A name under `localhost` is this computer, as RFC 6761 states. */
function targetHost(hostname) {
  const name = hostname.replace(/^\[|\]$/g, '');
  return name === 'localhost' || name.endsWith('.localhost') ? '127.0.0.1' : name;
}

const proxy = createServer((req, res) => {
  const hosts = allowedHosts(req.headers['proxy-authorization']);
  if (hosts === null) {
    res.writeHead(407, { 'proxy-authenticate': 'Basic realm="worker"' }).end();
    return;
  }
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!hosts.has(hostPort(url))) {
    log(`The filter proxy blocked ${req.method} ${url.origin}.`);
    res.writeHead(403, { 'content-type': 'text/plain' }).end('The browser worker blocks this origin.');
    return;
  }
  const headers = { ...req.headers };
  delete headers['proxy-authorization'];
  delete headers['proxy-connection'];
  const upstream = request(
    { host: targetHost(url.hostname), port: url.port || 80, path: url.pathname + url.search, method: req.method, headers },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
      // The site closed its connection before the end of the reply. `pipe` does not end
      // `res`, so the proxy closes its connection to the browser itself.
      reply.on('close', () => {
        if (!reply.complete) res.destroy();
      });
    },
  );
  upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  // The browser closed its connection before the end of the reply, for example at a
  // cancelled download. The proxy then closes its connection to the site too.
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
});
proxy.on('connect', (req, socket, head) => {
  const hosts = allowedHosts(req.headers['proxy-authorization']);
  if (hosts === null) {
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="worker"\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const target = String(req.url);
  if (!hosts.has(target)) {
    log(`The filter proxy blocked CONNECT ${target}.`);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const colon = target.lastIndexOf(':');
  const upstream = connect(Number(target.slice(colon + 1)), targetHost(target.slice(0, colon)), () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

const gate = createServer((_req, res) => {
  res.writeHead(404).end();
});
gate.on('upgrade', (req, socket, head) => {
  if (!hasSecret(req.headers.authorization)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    return;
  }
  const upstream = connect(serverPort, '127.0.0.1', () => {
    // run-server on 127.0.0.1 accepts only a loopback Host header, so the gate sets one.
    const lines = ['GET / HTTP/1.1', `Host: 127.0.0.1:${serverPort}`, 'x-playwright-browser: chromium', `x-playwright-launch-options: ${LAUNCH_OPTIONS}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (!DROPPED_HEADERS.has(req.rawHeaders[i].toLowerCase())) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

const listen = (server, listenPort, listenHost) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, resolve);
  });

const cli = join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'cli.js');
// run-server exits when its stdin closes, but only if it reads stdin. The `--import`
// makes it read. A worker that a signal ends closes the pipe, so run-server ends too.
// Playwright adds its own `close` listener only after run-server listens. Before that,
// no browser runs, so the preload ends run-server itself.
const STDIN_PRELOAD = `process.stdin.resume();
process.stdin.once('close', () => { if (process.stdin.listenerCount('close') === 0) process.exit(0); });`;
// The Chromium sandbox needs a user namespace. The default seccomp profile of Docker
// refuses one. The wrapper of the image starts Chromium with its sandbox only if
// ZELKOVA_CHROMIUM_SANDBOX is 1. The deploy guide states the profile that allows it.
// The sandbox also calls chroot in the namespace, so the check does that too.
//
// A worker of the image stops here if Chromium cannot run with its sandbox (#820).
// ZELKOVA_WORKER_ALLOW_NO_SANDBOX=1 permits the start. A worker outside the image
// makes no check.
const ALLOW_VARIABLE = 'ZELKOVA_WORKER_ALLOW_NO_SANDBOX';
let serverOptions = {};
if (inImage) {
  const check = ['--user', '--map-root-user', 'chroot', '/', 'true'];
  const sandbox = asRoot && spawnSync('unshare', check, { uid: BROWSER_USER.uid, gid: BROWSER_USER.gid, stdio: 'ignore' }).status === 0;
  const cause = asRoot
    ? 'the container refuses a user namespace. Give the container the seccomp profile seccomp.json of the worker directory.'
    : 'the worker does not start as root. Start the container as root, the default user of the image.';
  if (sandbox) log('Chromium runs with its sandbox.');
  else if (process.env[ALLOW_VARIABLE] === '1') log(`Warning: Chromium runs without its sandbox, because ${cause} ${ALLOW_VARIABLE} is 1, so the worker starts.`);
  else {
    process.stderr.write(`Chromium cannot run with its sandbox, because ${cause} The worker stops. To start it without the sandbox, set ${ALLOW_VARIABLE} to 1.\n`);
    process.exit(2);
  }
  if (asRoot) {
    const env = { ...process.env, HOME: BROWSER_USER.home, ZELKOVA_CHROMIUM_SANDBOX: sandbox ? '1' : '0' };
    serverOptions = { uid: BROWSER_USER.uid, gid: BROWSER_USER.gid, env };
  }
}
const runServer = spawn(
  process.execPath,
  ['--import', `data:text/javascript,${encodeURIComponent(STDIN_PRELOAD)}`, cli, 'run-server', '--host', '127.0.0.1', '--port', String(serverPort)],
  { stdio: ['pipe', 'pipe', 'inherit'], ...serverOptions },
);
if (asRoot) {
  // The gate user is not the browser user, and it has no root rights.
  process.setgroups([]);
  process.setgid(GATE_USER.gid);
  process.setuid(GATE_USER.uid);
}
let stopping = false;
runServer.on('exit', (code, signal) => {
  if (!stopping) process.stderr.write(`Playwright run-server ended with ${signal ?? `the code ${code}`}.\n`);
  process.exit(stopping ? 0 : 1);
});
const stop = () => {
  if (stopping) return;
  stopping = true;
  gate.close();
  proxy.close();
  // run-server ignores SIGTERM after its first browser. When its stdin closes, it closes
  // each browser and then exits. The gate user cannot send a signal to the browser user.
  runServer.stdin.end();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
// A parent with an IPC channel, such as `startTestWorker`, can end without a signal to
// the worker. The channel then disconnects, and the worker stops. A container has no
// IPC channel.
if (process.channel) process.once('disconnect', stop);

// run-server prints one line when it listens. Its path is `/`, so the line holds no secret.
await new Promise((resolve) => {
  let text = '';
  const onData = (chunk) => {
    text += chunk;
    if (!text.includes('Listening on')) return;
    runServer.stdout.off('data', onData);
    runServer.stdout.resume();
    resolve();
  };
  runServer.stdout.setEncoding('utf8');
  runServer.stdout.on('data', onData);
});
await listen(proxy, proxyPort, '127.0.0.1');
await listen(gate, port, host);
// This line comes after the listen. A local worker that starts again can take each new
// line as its ready line.
log(`The browser worker is ready on ${host}:${port}.`);
