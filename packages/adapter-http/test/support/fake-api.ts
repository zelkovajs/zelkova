import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request that reached the fake. */
export interface ReceivedRequest {
  method: string;
  /** The path and the query, as the client sent them. */
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** The token that the fake accepts by default. */
export const FAKE_TOKEN = 'fake-token-7f3a91';

/**
 * An in-process fake of a REST API on 127.0.0.1. No test calls a real API.
 *
 * - `GET /api/customers/<id>` returns a customer, or `404`.
 * - `POST /api/customers` adds a customer, or answers `409` for an email that exists.
 * - `GET /api/status/<code>` answers with that status. The query field `retryAfter` sets `Retry-After`.
 * - `GET /api/slow` answers only when the client closes the request.
 * - `GET /api/text` answers `200` with a body that is not JSON.
 * - `GET /api/empty` answers `204`.
 * - `GET /api/redirect` answers `302` to a different host.
 * - `GET /v1/query/web-analytics/visits/count` returns a count.
 * - Each other request returns the request itself as JSON.
 */
export class FakeApi {
  readonly requests: ReceivedRequest[] = [];
  readonly customers = new Map<string, { id: string; name: string; email: string }>([
    ['c1', { id: 'c1', name: 'Ada', email: 'ada@example.com' }],
  ]);
  /** The header and the value that the fake accepts. Each other request gets `401`. */
  auth: { header: string; value: string } = { header: 'authorization', value: `Bearer ${FAKE_TOKEN}` };
  /** If it is set, it decides about the `Authorization` header in place of `auth`. */
  accept: ((authorization: string | undefined) => boolean) | null = null;

  #server: Server | null = null;
  #baseUrl: string | null = null;

  get baseUrl(): string {
    if (this.#baseUrl === null) throw new Error('The fake API does not listen yet.');
    return this.#baseUrl;
  }

  async listen(): Promise<void> {
    const server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#server = server;
    this.#baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const received: ReceivedRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
    this.requests.push(received);
    const url = new URL(received.url, 'http://fake');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    const accepted = this.accept !== null ? this.accept(req.headers.authorization) : req.headers[this.auth.header.toLowerCase()] === this.auth.value;
    if (!accepted) return json(401, { error: 'unauthorized' });

    const customer = /^\/api\/customers\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && customer !== null) {
      const found = this.customers.get(decodeURIComponent(customer[1]!));
      return found === undefined ? json(404, { error: 'not found' }) : json(200, found);
    }
    if (req.method === 'POST' && url.pathname === '/api/customers') {
      const input = JSON.parse(received.body) as { name: string; email: string };
      if ([...this.customers.values()].some((c) => c.email === input.email)) return json(409, { error: 'conflict' });
      const id = `c${this.customers.size + 1}`;
      this.customers.set(id, { id, ...input });
      return json(201, { id, ...input });
    }
    const status = /^\/api\/status\/(\d{3})$/.exec(url.pathname);
    if (status !== null) {
      const retryAfter = url.searchParams.get('retryAfter');
      return json(Number(status[1]), { error: 'status' }, retryAfter === null ? {} : { 'retry-after': retryAfter });
    }
    if (url.pathname === '/api/slow') {
      // No answer. The client closes the request.
      return;
    }
    if (url.pathname === '/api/text') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>not json</html>');
      return;
    }
    if (url.pathname === '/api/empty') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/api/redirect') {
      res.writeHead(302, { location: 'http://evil.example/steal' });
      res.end();
      return;
    }
    if (url.pathname === '/v1/query/web-analytics/visits/count') {
      return json(200, { data: { total: 1234, devices: 567 } });
    }
    return json(200, { method: received.method, url: received.url, body: received.body === '' ? null : (JSON.parse(received.body) as unknown) });
  }
}
