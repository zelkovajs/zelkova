// A small SOCKS5 client for the userspace mode of Tailscale. `pg` has no proxy
// support, but it takes a `stream` option. `socksStream` gives such a stream:
// it connects through the SOCKS5 server of tailscaled.
import net from 'node:net';
import { Duplex } from 'node:stream';

// Each reply gets the code of a socket error, so that a client such as
// adapter-postgres maps it as it maps a direct connection failure.
const REPLIES = {
  1: ['general failure', 'ECONNREFUSED'],
  2: ['not allowed by the ruleset', 'ECONNREFUSED'],
  3: ['network unreachable', 'ENETUNREACH'],
  4: ['host unreachable', 'EHOSTUNREACH'],
  5: ['connection refused', 'ECONNREFUSED'],
  6: ['TTL expired', 'EHOSTUNREACH'],
  7: ['command not supported', 'ECONNREFUSED'],
  8: ['address type not supported', 'ECONNREFUSED'],
};

function socksError(message, code) {
  return Object.assign(new Error(message), { code });
}

/** Opens a TCP connection to host:port through the SOCKS5 server at `proxy` (socks5://host:port). */
export function socksConnect(proxy, host, port, timeoutMs = 5000) {
  const url = new URL(proxy);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    let buffer = Buffer.alloc(0);
    let step = 'greeting';
    const fail = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(timeoutMs, () => fail(socksError(`SOCKS5 timeout after ${timeoutMs} ms`, 'ETIMEDOUT')));
    socket.once('error', fail);
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])));
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (step === 'greeting') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5 || buffer[1] !== 0) return fail(new Error('SOCKS5 server refused the no-auth method'));
        buffer = buffer.subarray(2);
        step = 'connect';
        socket.write(connectRequest(host, port));
      }
      if (step === 'connect') {
        if (buffer.length < 5) return;
        if (buffer[1] !== 0) {
          const [text, code] = REPLIES[buffer[1]] ?? [String(buffer[1]), 'ECONNREFUSED'];
          return fail(socksError(`SOCKS5 connect failed: ${text}`, code));
        }
        const addressLength = { 1: 4, 3: 1 + buffer[4], 4: 16 }[buffer[3]];
        if (addressLength === undefined) return fail(new Error('SOCKS5 reply has an unknown address type'));
        const total = 4 + addressLength + 2;
        if (buffer.length < total) return;
        socket.off('data', onData);
        socket.off('error', fail);
        socket.setTimeout(0);
        const rest = buffer.subarray(total);
        if (rest.length > 0) socket.unshift(rest);
        resolve(socket);
      }
    };
    socket.on('data', onData);
  });
}

function connectRequest(host, port) {
  const portBytes = [port >> 8, port & 0xff];
  if (net.isIPv4(host)) {
    return Buffer.from([5, 1, 0, 1, ...host.split('.').map(Number), ...portBytes]);
  }
  const name = Buffer.from(host);
  return Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from(portBytes)]);
}

/** A stream for the `stream` option of `pg`. pg calls connect(port, host) and waits for 'connect'. */
class SocksStream extends Duplex {
  #proxy;
  #inner = null;

  constructor(proxy) {
    super();
    this.#proxy = proxy;
  }

  setNoDelay() {
    return this;
  }

  setKeepAlive() {
    return this;
  }

  connect(port, host) {
    socksConnect(this.#proxy, host, Number(port)).then(
      (socket) => {
        // pg can destroy the stream at its timeout while the handshake still runs.
        if (this.destroyed) {
          socket.destroy();
          return;
        }
        this.#inner = socket;
        socket.on('data', (data) => {
          if (!this.push(data)) socket.pause();
        });
        socket.on('end', () => this.push(null));
        socket.on('error', (error) => this.destroy(error));
        socket.on('close', () => this.destroy());
        this.emit('connect');
      },
      (error) => this.destroy(error),
    );
    return this;
  }

  _read() {
    this.#inner?.resume();
  }

  _write(chunk, encoding, callback) {
    if (!this.#inner) return callback(new Error('The SOCKS5 stream is not connected'));
    this.#inner.write(chunk, encoding, callback);
  }

  _final(callback) {
    if (!this.#inner) return callback();
    this.#inner.end(callback);
  }

  _destroy(error, callback) {
    this.#inner?.destroy();
    callback(error);
  }
}

/** The value for the `stream` option of `pg`. */
export function socksStream(proxy) {
  return () => new SocksStream(proxy);
}
