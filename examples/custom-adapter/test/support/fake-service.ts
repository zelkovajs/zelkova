import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { FakeModelReply, FakeReceivedRequest, ModelAdapterFake } from '@zelkovajs/core/testing/model';

/** The API key that the fake accepts. Each other key is a rejected key. */
export const FAKE_API_KEY = 'example-test-key';

/** A file in the fake file store. */
interface StoredFile {
  body: Buffer;
  contentType: string | null;
  modifiedAt: string;
  etag: string;
}

/**
 * An in-process fake of the example service on 127.0.0.1. It answers the key-value
 * API, the file API and the model API. No test calls a real service.
 *
 * A key or a file path that starts with `slow` gets no answer until the client closes
 * the request. The conformance suites use it to check an abort.
 */
export class FakeService {
  /** The key-value store. The key `greeting` exists from the start. */
  readonly values = new Map<string, string>([['greeting', 'hello']]);
  readonly files = new Map<string, StoredFile>();
  /** The `idempotency-key` header of each request that changed data, in order. */
  readonly idempotencyKeys: string[] = [];
  /** The fake of the model API for `modelAdapterConformance`. */
  readonly model: ModelAdapterFake;

  #server: Server | null = null;
  #baseUrl: string | null = null;
  #replies: FakeModelReply[] = [];
  #received: FakeReceivedRequest[] = [];
  #closed = 0;
  #version = 0;

  constructor() {
    this.model = {
      credential: FAKE_API_KEY,
      reply: (reply) => {
        this.#replies.push(reply);
      },
      received: () => this.#received,
      closedByClient: () => this.#closed,
      reset: () => {
        this.#replies = [];
        this.#received = [];
        this.#closed = 0;
      },
    };
  }

  /** The base URL of the API. It exists after `listen`. */
  get baseUrl(): string {
    if (this.#baseUrl === null) throw new Error('The fake service does not listen yet.');
    return this.#baseUrl;
  }

  async listen(): Promise<void> {
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch((error: unknown) => send(res, 500, { error: { type: 'fake_failed', message: String(error) } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#server = server;
    this.#baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://fake');

    if (req.headers.authorization !== `Bearer ${FAKE_API_KEY}`) return error(res, 401, 'unauthorized');
    if (req.method !== 'GET') this.idempotencyKeys.push(String(req.headers['idempotency-key']));

    if (req.method === 'GET' && url.pathname === '/v1/me') return send(res, 200, { account: 'test' });

    if (url.pathname.startsWith('/v1/kv/')) {
      const key = decodeURIComponent(url.pathname.slice('/v1/kv/'.length));
      if (key.startsWith('slow')) return this.#hang(res);
      if (req.method === 'GET') {
        const value = this.values.get(key);
        return value === undefined ? error(res, 404, 'not_found') : send(res, 200, { key, value });
      }
      if (req.method === 'PUT') {
        const { value } = JSON.parse(body.toString('utf8')) as { value: string };
        this.values.set(key, value);
        return send(res, 200, { key, value });
      }
    }

    if (url.pathname === '/v1/files' && req.method === 'GET') return this.#list(url, res);

    if (url.pathname.startsWith('/v1/files/')) {
      const path = url.pathname.slice('/v1/files/'.length).split('/').map(decodeURIComponent).join('/');
      if (path.startsWith('slow')) return this.#hang(res);
      const file = this.files.get(path);
      if (req.method === 'GET') {
        if (file === undefined) return error(res, 404, 'not_found');
        res.statusCode = 200;
        if (file.contentType !== null) res.setHeader('content-type', file.contentType);
        res.setHeader('x-modified-at', file.modifiedAt);
        res.setHeader('etag', file.etag);
        res.end(file.body);
        return;
      }
      if (req.method === 'PUT') {
        const contentType = req.headers['content-type'] ?? null;
        const stored: StoredFile = { body, contentType, modifiedAt: new Date().toISOString(), etag: `"${(this.#version += 1)}"` };
        this.files.set(path, stored);
        return send(res, 200, infoOf(path, stored));
      }
      if (req.method === 'DELETE') {
        if (file === undefined) return error(res, 404, 'not_found');
        this.files.delete(path);
        res.statusCode = 204;
        res.end();
        return;
      }
    }

    if (url.pathname === '/v1/complete' && req.method === 'POST') return this.#complete(body, res);

    return error(res, 404, 'not_found');
  }

  #list(url: URL, res: ServerResponse): void {
    const prefix = url.searchParams.get('prefix') ?? '';
    const limit = Number(url.searchParams.get('limit') ?? '100');
    const start = Number(url.searchParams.get('cursor') ?? '0');
    const paths = [...this.files.keys()].filter((path) => path.startsWith(prefix)).sort();
    const items = paths.slice(start, start + limit).map((path) => infoOf(path, this.files.get(path)!));
    const next = start + limit < paths.length ? String(start + limit) : null;
    send(res, 200, { items, next });
  }

  #complete(raw: Buffer, res: ServerResponse): void {
    const body = JSON.parse(raw.toString('utf8')) as {
      system: string;
      messages: Array<{ role: string; text: string }>;
      maxOutputTokens: number;
      responseSchema?: object;
    };
    this.#received.push({ system: body.system, messages: body.messages, maxOutputTokens: body.maxOutputTokens, responseSchema: body.responseSchema });
    const reply = this.#replies.shift();
    if (reply === undefined) return error(res, 500, 'no_reply');
    switch (reply.kind) {
      case 'text':
        return send(res, 200, { text: reply.text, stopReason: 'end', usage: reply.usage ?? { inputTokens: 10, outputTokens: 2 } });
      case 'max_tokens':
        return send(res, 200, { text: reply.text, stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 2 } });
      case 'rate_limited':
        res.setHeader('retry-after', String(reply.retryAfterMs / 1000));
        return error(res, 429, 'rate_limited');
      case 'overloaded':
        return error(res, 503, 'overloaded');
      case 'server_error':
        return error(res, 500, 'server_error');
      case 'credential_rejected':
        return error(res, 401, 'unauthorized');
      case 'context_too_long':
        return error(res, 400, 'context_too_long');
      case 'hang':
        return this.#hang(res);
      case 'tool_call':
        // The example model has no tools, so the suite does not send this reply.
        return error(res, 500, 'no_tools');
    }
  }

  /** Sends no answer. When the client closes the request, the fake counts it. */
  #hang(res: ServerResponse): void {
    res.on('close', () => {
      if (!res.writableEnded) this.#closed += 1;
    });
  }
}

function infoOf(path: string, file: StoredFile): Record<string, unknown> {
  return { path, size: file.body.byteLength, contentType: file.contentType, modifiedAt: file.modifiedAt, etag: file.etag };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function error(res: ServerResponse, status: number, type: string): void {
  send(res, status, { error: { type, message: `The fake service answered ${status} ${type}.` } });
}
