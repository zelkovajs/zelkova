import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext } from '@zelkovajs/adapter-kit/contracts';
import { defineAdapters } from '@zelkovajs/core/contracts';
import { databaseAdapterConformance } from '@zelkovajs/core/testing/database';

import { HttpApiAdapter, compilePath, expandPath, retryAfterSeconds } from '../src/index.js';
import type { HttpConfig, HttpOperations } from '../src/index.js';

import { FAKE_TOKEN, FakeApi } from './support/fake-api.js';

// #region http-adapter
// Two reviewed requests to the Vercel Web Analytics API. A workflow gives the time
// range. The project and the team are fixed, so a caller cannot read another project.
// The secret `connection.vercel` holds the bearer token.
const webAnalytics = {
  visitsCount: {
    method: 'GET',
    path: '/v1/query/web-analytics/visits/count',
    input: z.object({ from: z.string(), to: z.string() }),
    query: ['from', 'to'],
    fixedQuery: { projectId: 'prj_example', teamId: 'team_example' },
    effect: 'read',
  },
  visitsAggregate: {
    method: 'GET',
    path: '/v1/query/web-analytics/visits/aggregate',
    input: z.object({ from: z.string(), to: z.string(), by: z.enum(['path', 'referrer', 'country']) }),
    query: ['from', 'to', 'by'],
    fixedQuery: { projectId: 'prj_example', teamId: 'team_example' },
    effect: 'read',
  },
} satisfies HttpOperations;

const adapters = {
  analytics: HttpApiAdapter.configure({ baseUrl: 'https://api.vercel.com', credentials: 'vercel', timeout: '10s', operations: webAnalytics }),
};
// #endregion http-adapter

const operations = {
  customerById: {
    method: 'GET',
    path: '/customers/:id',
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string(), name: z.string(), email: z.string() }),
    effect: 'read',
  },
  addCustomer: {
    method: 'POST',
    path: '/customers',
    input: z.object({ name: z.string(), email: z.string() }),
    body: ['name', 'email'],
    effect: 'write',
  },
  status: {
    method: 'GET',
    path: '/status/:code',
    input: z.object({ code: z.number().int(), retryAfter: z.string().optional() }),
    query: ['retryAfter'],
    effect: 'read',
  },
  slow: { method: 'GET', path: '/slow', input: z.object({}), effect: 'read' },
  text: { method: 'GET', path: '/text', input: z.object({}), effect: 'read' },
  empty: { method: 'DELETE', path: '/empty', input: z.object({}), effect: 'write' },
  redirect: { method: 'GET', path: '/redirect', input: z.object({}), effect: 'read' },
  echo: {
    method: 'GET',
    path: '/echo/:id/items:search',
    input: z.object({ id: z.string(), tags: z.array(z.string()).optional(), limit: z.number().optional(), secret: z.string().optional() }),
    query: ['tags', 'limit', 'secret'],
    fixedQuery: { projectId: 'prj_1', verbose: true },
    effect: 'read',
  },
  echoFile: {
    method: 'GET',
    path: '/files/:name.json',
    input: z.object({ name: z.string() }),
    effect: 'read',
  },
  putItem: {
    method: 'PUT',
    path: '/items/:id',
    input: z.object({ id: z.string(), value: z.number(), note: z.string().optional() }),
    body: ['value', 'note'],
    effect: 'write',
  },
  wrongOutput: {
    method: 'GET',
    path: '/wrong',
    input: z.object({}),
    output: z.object({ count: z.number() }),
    effect: 'read',
  },
} satisfies HttpOperations;

const api = new FakeApi();
const config = (extra: Partial<HttpConfig> = {}): HttpConfig => ({ baseUrl: `${api.baseUrl}/api`, credentials: 'crm', operations, ...extra });
const context = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({ signal, idempotencyKey: 'run-1:step-2:call-3' });

const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ZelkovaError);
  return error as ZelkovaError;
};

beforeAll(async () => {
  await api.listen();
});

afterAll(async () => {
  await api.close();
});

databaseAdapterConformance(async () => new HttpApiAdapter(config()), {
  read: ['customerById', { id: 'c1' }],
  missing: ['deleteEverything', {}],
  credential: FAKE_TOKEN,
  // The adapter sends no request in `open`. So only a credential that is not valid fails `open`.
  rejectedCredential: '{"header": 42}',
  slow: ['slow', {}],
  errors: [
    { call: ['addCustomer', { name: 'Ada', email: 'ada@example.com' }], code: 'conflict' },
    { call: ['customerById', { id: 'nobody' }], code: 'not_found' },
    { call: ['status', { code: 429 }], code: 'rate_limited' },
    { call: ['status', { code: 503 }], code: 'source_unavailable' },
    { call: ['text', {}], code: 'internal' },
  ],
});

describe('HttpApiAdapter', () => {
  let adapter: HttpApiAdapter;

  beforeEach(async () => {
    api.requests.length = 0;
    api.auth = { header: 'authorization', value: `Bearer ${FAKE_TOKEN}` };
    adapter = new HttpApiAdapter(config());
    await adapter.open(FAKE_TOKEN);
  });

  it('is a database adapter that the application module accepts', () => {
    const registry = defineAdapters(adapters);
    expect(registry.get('analytics')).toEqual({ name: 'analytics', kind: 'database', system: 'http', secret: 'connection.vercel' });
  });

  it('runs the example operations with the fixed query fields', async () => {
    const analytics = new HttpApiAdapter({ baseUrl: api.baseUrl, credentials: 'vercel', operations: webAnalytics });
    await analytics.open(FAKE_TOKEN);
    await expect(analytics.execute('visitsCount', { from: '2026-11-01', to: '2026-12-01' }, context())).resolves.toEqual({
      data: { total: 1234, devices: 567 },
    });
    expect(api.requests.at(-1)!.url).toBe('/v1/query/web-analytics/visits/count?projectId=prj_example&teamId=team_example&from=2026-11-01&to=2026-12-01');
    expect(api.requests.at(-1)!.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
  });

  it('returns the parsed JSON body, and null for an empty body', async () => {
    await expect(adapter.execute('customerById', { id: 'c1' }, context())).resolves.toEqual({ id: 'c1', name: 'Ada', email: 'ada@example.com' });
    await expect(adapter.execute('empty', {}, context())).resolves.toBeNull();
  });

  it('sends the path fields, the query fields and the fixed query fields', async () => {
    await adapter.execute('echo', { id: 'x1', tags: ['a', 'b c'], limit: 5 }, context());
    expect(api.requests.at(-1)!.url).toBe('/api/echo/x1/items:search?projectId=prj_1&verbose=true&tags=a&tags=b+c&limit=5');
    await adapter.execute('echoFile', { name: 'report' }, context());
    expect(api.requests.at(-1)!.url).toBe('/api/files/report.json');
  });

  it('sends the body fields as JSON, without the fields that have no value', async () => {
    await expect(adapter.execute('putItem', { id: 'i1', value: 3 }, context())).resolves.toMatchObject({ method: 'PUT', body: { value: 3 } });
    expect(api.requests.at(-1)!.headers['content-type']).toBe('application/json');
    expect(api.requests.at(-1)!.url).toBe('/api/items/i1');
  });

  it('URL-encodes each path value, so a value cannot add a segment, a query or a host', async () => {
    await adapter.execute('echo', { id: 'a/b?c=1#d' }, context());
    await adapter.execute('echo', { id: '@evil.example' }, context());
    await adapter.execute('echo', { id: '%2e%2e' }, context());
    await adapter.execute('echo', { id: '...' }, context());
    expect(api.requests.map((request) => request.url)).toEqual([
      '/api/echo/a%2Fb%3Fc%3D1%23d/items:search?projectId=prj_1&verbose=true',
      '/api/echo/%40evil.example/items:search?projectId=prj_1&verbose=true',
      '/api/echo/%252e%252e/items:search?projectId=prj_1&verbose=true',
      '/api/echo/.../items:search?projectId=prj_1&verbose=true',
    ]);
  });

  it('refuses a path value that a URL reads as "." or "..", or an empty value, and sends no request', async () => {
    for (const id of ['..', '.', '']) {
      const error = await failure(adapter.execute('echo', { id }, context()));
      expect(error.code).toBe('invalid_input');
      expect(error.details).toEqual({ operation: 'echo', field: 'id' });
    }
    expect(api.requests).toEqual([]);
  });

  it('keeps the fixed base URL: it does not follow a redirect', async () => {
    const error = await failure(adapter.execute('redirect', {}, context()));
    expect(error.code).toBe('internal');
    expect(error.details).toMatchObject({ status: 302, reason: 'redirect_refused' });
    expect(api.requests).toHaveLength(1);
  });

  it('refuses a path template that can leave the base URL', () => {
    const bad = ['//evil.example/x', 'https://evil.example/x', 'customers', '/a/../b', '/a/%2E%2E/b', '/a/./b', '/a?x=1', '/a#f', '/a\\b', '/a//b'];
    for (const path of bad) {
      expect(() => new HttpApiAdapter(config({ operations: { op: { method: 'GET', path, input: z.object({}), effect: 'read' } } })), path).toThrow(ZelkovaError);
    }
  });

  it('refuses a base URL with a query, a fragment, a user or a scheme other than http', () => {
    for (const baseUrl of ['https://api.example.com/?key=1', 'https://api.example.com/#x', 'https://u:p@api.example.com', 'ftp://api.example.com', 'not a url', '']) {
      expect(() => new HttpApiAdapter(config({ baseUrl })), baseUrl).toThrow(ZelkovaError);
    }
  });

  it('sends the idempotency key with a write operation only', async () => {
    await adapter.execute('putItem', { id: 'i1', value: 1 }, context());
    expect(api.requests.at(-1)!.headers['idempotency-key']).toBe('run-1:step-2:call-3');
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(api.requests.at(-1)!.headers['idempotency-key']).toBeUndefined();
  });

  it('sends a JSON credential in its own header', async () => {
    api.auth = { header: 'x-api-key', value: 'key-123' };
    const keyed = new HttpApiAdapter(config());
    await keyed.open(JSON.stringify({ header: 'X-Api-Key', value: 'key-123' }));
    await expect(keyed.execute('customerById', { id: 'c1' }, context())).resolves.toMatchObject({ id: 'c1' });
    expect(api.requests.at(-1)!.headers.authorization).toBeUndefined();
  });

  it('sends no credential without one', async () => {
    const open = new HttpApiAdapter(config({ credentials: undefined }));
    await open.open(null);
    const error = await failure(open.execute('customerById', { id: 'c1' }, context()));
    expect(api.requests.at(-1)!.headers.authorization).toBeUndefined();
    expect(error.details).toMatchObject({ reason: 'credential_rejected' });
  });

  it('refuses a credential that is not valid in open, with source_unavailable', async () => {
    for (const credential of ['', '   ', '{not json', '{"header": "bad header", "value": "x"}', '{"header": "x-key"}', 'line\nbreak']) {
      const error = await failure(new HttpApiAdapter(config()).open(credential));
      expect(error.code, credential).toBe('source_unavailable');
      expect(error.details).toEqual({ reason: 'credential_invalid' });
      expect(error.message).not.toContain(credential.trim() === '' ? '\u0000' : credential);
    }
  });

  describe('the error map', () => {
    const cases: Array<[number, string, Record<string, unknown>]> = [
      [400, 'invalid_input', {}],
      [401, 'source_unavailable', { reason: 'credential_rejected' }],
      [403, 'source_unavailable', { reason: 'credential_rejected' }],
      [404, 'not_found', {}],
      [408, 'source_unavailable', { reason: 'request_timeout' }],
      [409, 'conflict', {}],
      [418, 'internal', {}],
      [422, 'invalid_input', {}],
      [429, 'rate_limited', {}],
      [500, 'source_unavailable', { reason: 'server_error' }],
      [502, 'source_unavailable', { reason: 'server_error' }],
      [503, 'source_unavailable', { reason: 'server_error' }],
    ];
    it.each(cases)('maps status %i to %s', async (status, code, details) => {
      const error = await failure(adapter.execute('status', { code: status }, context()));
      expect(error.code).toBe(code);
      expect(error.details).toEqual({ operation: 'status', status, ...details });
    });

    it('gives retryAfter for 429 with Retry-After', async () => {
      const error = await failure(adapter.execute('status', { code: 429, retryAfter: '7' }, context()));
      expect(error.code).toBe('rate_limited');
      expect(error.details).toEqual({ operation: 'status', status: 429, retryAfter: '7s' });
    });

    it('maps a wrong token to source_unavailable with credential_rejected', async () => {
      const wrong = new HttpApiAdapter(config());
      await wrong.open('wrong-token');
      const error = await failure(wrong.execute('customerById', { id: 'c1' }, context()));
      expect(error.code).toBe('source_unavailable');
      expect(error.details).toEqual({ operation: 'customerById', status: 401, reason: 'credential_rejected' });
    });

    it('maps a network error to source_unavailable', async () => {
      const closed = await closedPort();
      const offline = new HttpApiAdapter(config({ baseUrl: `http://127.0.0.1:${closed}` }));
      await offline.open(FAKE_TOKEN);
      const error = await failure(offline.execute('customerById', { id: 'c1' }, context()));
      expect(error.code).toBe('source_unavailable');
      expect(error.details).toEqual({ operation: 'customerById', reason: 'unreachable' });
    });

    it('maps the timeout to timeout, and stops the request', async () => {
      const short = new HttpApiAdapter(config({ timeout: '200ms' }));
      await short.open(FAKE_TOKEN);
      const started = Date.now();
      const error = await failure(short.execute('slow', {}, context()));
      expect(error.code).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('keeps a timeout above the timer limit of Node.js, so the request does not stop at once (#808)', async () => {
      const long = new HttpApiAdapter(config({ timeout: '30d' }));
      await long.open(FAKE_TOKEN);
      await expect(long.execute('customerById', { id: 'c1' }, context())).resolves.toBeDefined();
    });

    it('maps a reply that does not match the output schema to internal', async () => {
      const error = await failure(adapter.execute('wrongOutput', {}, context()));
      expect(error.code).toBe('internal');
      expect(error.details).toMatchObject({ reason: 'output_mismatch' });
    });
  });

  it('puts no token, no query value and no header in an error', async () => {
    const errors: ZelkovaError[] = [];
    const wrong = new HttpApiAdapter(config());
    await wrong.open(FAKE_TOKEN.toUpperCase());
    errors.push(await failure(wrong.execute('echo', { id: 'x', secret: 'query-secret-42' }, context())));
    errors.push(await failure(adapter.execute('status', { code: 500, retryAfter: 'query-secret-42' }, context())));
    errors.push(await failure(adapter.execute('wrongOutput', {}, context())));
    for (const error of errors) {
      const text = `${error.message} ${JSON.stringify(error.details)} ${inspect(error, { depth: 5 })}`;
      expect(text).not.toContain(FAKE_TOKEN);
      expect(text).not.toContain(FAKE_TOKEN.toUpperCase());
      expect(text).not.toContain('query-secret-42');
      expect(text).not.toContain('Bearer');
    }
  });

  it('refuses a call before open, with internal', async () => {
    const error = await failure(new HttpApiAdapter(config()).execute('customerById', { id: 'c1' }, context()));
    expect(error.code).toBe('internal');
  });
});

describe('the startup checks', () => {
  const op = (extra: Record<string, unknown>) => ({ op: { method: 'GET', path: '/a', input: z.object({}), effect: 'read', ...extra } });
  const problemsOf = (operations: Record<string, unknown>): string[] => {
    try {
      new HttpApiAdapter({ baseUrl: 'https://api.example.com', operations } as unknown as HttpConfig);
    } catch (error) {
      expect(error).toBeInstanceOf(ZelkovaError);
      expect((error as ZelkovaError).code).toBe('invalid_input');
      return (error as ZelkovaError).details!['problems'] as string[];
    }
    return [];
  };

  it('refuses a fixed query field with the name of an input field', () => {
    const problems = problemsOf(op({ input: z.object({ projectId: z.string() }), query: ['projectId'], fixedQuery: { projectId: 'prj_1' } }));
    expect(problems).toEqual(['The operation "op" has the fixed query field "projectId", and its input schema has a field with the same name.']);
  });

  it('refuses an input field that the operation does not send, and a field that the input does not have', () => {
    expect(problemsOf(op({ input: z.object({ a: z.string() }) }))).toEqual([
      'The operation "op" does not send the input field "a". Put it in the path, "query" or "body".',
    ]);
    expect(problemsOf(op({ path: '/a/:id' }))).toEqual(['The operation "op" sends the field "id" in the path, and the input schema has no such key.']);
  });

  it('refuses a field in two places, a GET body, and an input that is not a z.object', () => {
    expect(problemsOf(op({ method: 'POST', input: z.object({ a: z.string() }), query: ['a'], body: ['a'] }))).toEqual([
      'The operation "op" sends the field "a" in the query and the body. Send each field in one place.',
    ]);
    expect(problemsOf(op({ body: [] }))).toEqual(['The operation "op" is a GET request, and a GET request has no body.']);
    expect(problemsOf(op({ input: z.string() }))).toEqual(['The operation "op" has an input schema that is not a z.object.']);
  });

  it('refuses a missing method, path, input or effect', () => {
    expect(problemsOf({ op: {} })).toHaveLength(4);
    expect(problemsOf(op({ method: 'TRACE' }))).toHaveLength(1);
    expect(problemsOf(op({ fixedQuery: { a: { b: 1 } } }))).toHaveLength(1);
  });

  it('refuses a timeout that is not a duration', () => {
    expect(() => new HttpApiAdapter({ baseUrl: 'https://api.example.com', timeout: 'soon' as never, operations: {} })).toThrow(ZelkovaError);
    expect(() => new HttpApiAdapter({ baseUrl: 'https://api.example.com', timeout: '0s', operations: {} })).toThrow(ZelkovaError);
  });
});

describe('compilePath and expandPath', () => {
  it('reads a field only at the start of a segment', () => {
    const result = compilePath('/v1/:id/items:search/:name.json');
    expect(result).toEqual({
      ok: true,
      path: {
        fields: ['id', 'name'],
        segments: [{ literal: 'v1' }, { field: 'id', suffix: '' }, { literal: 'items:search' }, { field: 'name', suffix: '.json' }],
      },
    });
  });

  it('refuses a value that makes a dot segment with the suffix', () => {
    const result = compilePath('/a/:x.');
    if (!result.ok) throw new Error('the path must compile');
    expect(expandPath(result.path, { x: '.' })).toEqual({ ok: false, field: 'x' });
    expect(expandPath(result.path, { x: 'v' })).toEqual({ ok: true, path: '/a/v.' });
  });
});

describe('retryAfterSeconds', () => {
  it('reads seconds and an HTTP date', () => {
    expect(retryAfterSeconds('5')).toBe(5);
    expect(retryAfterSeconds('1.2')).toBe(2);
    expect(retryAfterSeconds(new Date(10_000).toUTCString(), 0)).toBe(10);
    expect(retryAfterSeconds('-1')).toBeUndefined();
    expect(retryAfterSeconds('soon')).toBeUndefined();
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
});

/** A local port that no server holds. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('the description for the page of the data source (#949)', () => {
  it('states the URLs and each request, with no fixed query value', () => {
    const adapter = new HttpApiAdapter(config({ oauth: { tokenUrl: 'https://auth.example.com/token' } }));
    const description = adapter.describe();
    expect(description.source).toEqual([
      { name: 'Base URL', value: `${api.baseUrl}/api` },
      { name: 'Token URL', value: 'https://auth.example.com/token' },
    ]);
    expect(description.statements).toMatchObject({ echo: 'GET /echo/:id/items:search', putItem: 'PUT /items/:id' });
    expect(JSON.stringify(description)).not.toContain('prj_1');
    expect(new HttpApiAdapter(config()).describe().source).toHaveLength(1);
  });
});
