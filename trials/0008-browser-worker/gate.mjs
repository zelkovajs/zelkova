// Trial 0008, check 3: the gate of the worker. `run-server` answers `GET /json` with
// its `--path`, and it prints its URL with the path to stdout. So a secret path is not
// a secret. The gate listens on the network port of the worker container. It passes
// on only a WebSocket upgrade with the header `Authorization: Bearer <secret>`, to
// `run-server` on 127.0.0.1 of the container. Each other request gets 404.
//
// Run: WORKER_SECRET=<secret> node gate.mjs <host> <port> <run-server port>
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';

const secret = Buffer.from(`Bearer ${process.env.WORKER_SECRET ?? ''}`);
const [host = '0.0.0.0', port = '3000', upstreamPort = '3001'] = process.argv.slice(2);

function allowed(header) {
  const given = Buffer.from(String(header ?? ''));
  return secret.length > 'Bearer '.length && given.length === secret.length && timingSafeEqual(given, secret);
}

const server = createServer((_req, res) => {
  res.writeHead(404).end();
});
server.on('upgrade', (req, socket, head) => {
  if (!allowed(req.headers.authorization)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    return;
  }
  const upstream = connect(Number(upstreamPort), '127.0.0.1', () => {
    // The same request, to the path / of run-server, without the secret. run-server on
    // 127.0.0.1 accepts only a loopback Host header, so the gate sets one.
    const lines = [`GET / HTTP/1.1`, `Host: 127.0.0.1:${upstreamPort}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (name !== 'authorization' && name !== 'host') lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
server.listen(Number(port), host, () => process.stdout.write(`gate on ${host}:${port}\n`));
