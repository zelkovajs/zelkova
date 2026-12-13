// Trial 0008, check 5: a filter proxy for the browser contexts of the worker. It runs
// in the worker container beside `run-server`, on 127.0.0.1 only. Each context uses it
// through `newContext({ proxy })`.
//
// The proxy user name holds the allowed origins of the context, as base64url JSON. The
// password is an HMAC of that user name with the secret of the worker. So a page in
// the browser cannot choose its own list. The proxy refuses each request to a host and
// port that is not on the list. It sees each request of the context: each redirect,
// each request of a service worker, and each WebSocket (as CONNECT).
//
// Run: FILTER_PROXY_SECRET=<secret> node filter-proxy.mjs <port>
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';

const secret = process.env.FILTER_PROXY_SECRET ?? '';
const port = Number(process.argv[2] ?? 3128);

/** The password of a list: the context gives it, and the proxy checks it. */
export function proxyPassword(user, key) {
  return createHmac('sha256', key).update(user).digest('base64url');
}

/** `host:port` with the default port of the scheme. CONNECT always names the port. */
export function hostPort(url) {
  const u = new URL(url);
  const port = u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80');
  return `${u.hostname}:${port}`;
}

/** The allowed `host:port` values of the request, or null if the credentials are wrong. */
function allowedHosts(header) {
  const [scheme, value] = String(header ?? '').split(' ');
  if (scheme !== 'Basic' || value === undefined) return null;
  const text = Buffer.from(value, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  const user = text.slice(0, colon);
  const given = Buffer.from(text.slice(colon + 1));
  const expected = Buffer.from(proxyPassword(user, secret));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const origins = JSON.parse(Buffer.from(user, 'base64url').toString('utf8'));
  return new Set(origins.map(hostPort));
}

const challenge = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="worker"\r\nContent-Length: 0\r\n\r\n';
const log = (line) => process.stdout.write(`${line}\n`);

if (process.argv[1]?.endsWith('filter-proxy.mjs')) {
  const server = createServer((req, res) => {
    const hosts = allowedHosts(req.headers['proxy-authorization']);
    if (hosts === null) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="worker"' });
      return res.end();
    }
    const url = new URL(req.url);
    if (!hosts.has(hostPort(url))) {
      log(`blocked ${req.method} ${url.origin}`);
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('The worker blocks this origin.');
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = request(
      { host: url.hostname.endsWith('.localhost') ? '127.0.0.1' : url.hostname, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  server.on('connect', (req, socket, head) => {
    const hosts = allowedHosts(req.headers['proxy-authorization']);
    if (hosts === null) return socket.end(challenge);
    if (!hosts.has(req.url)) {
      log(`blocked CONNECT ${req.url}`);
      return socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    }
    const [host, targetPort] = req.url.split(':');
    const upstream = connect(Number(targetPort), host.endsWith('.localhost') ? '127.0.0.1' : host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  server.listen(port, '127.0.0.1', () => log(`filter proxy on 127.0.0.1:${port}`));
}
