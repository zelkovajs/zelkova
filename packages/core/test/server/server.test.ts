import { Agent, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';

import inject from 'light-my-request';
import { z } from 'zod';

import { afterAll, describe, expect, it } from 'vitest';

import { ZelkovaError, createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type {
  AdapterRegistrationId,
  AdminAccount,
  AdminAccountPage,
  Caller,
  Clock,
  ConnectionDetails,
  ConnectionList,
  ConnectionView,
  GrantId,
  HttpRequestRecord,
  InvitedAccount,
  IssuedServiceCredential,
  LinkBlock,
  LinkBlockPage,
  ListedAdminAccount,
  LogPage,
  ReissuedInvitation,
  RoleList,
  RunId,
  RunPage,
  SectionList,
  StepList,
  SystemInfo,
  ToolsDescription,
  WaitId,
} from '../../src/contracts/index.js';
import type { NewLogEntry } from '../../src/logger/index.js';
import { DataContext, Operation, fromOperation } from '../../src/index.js';
import { createData, defineAdapters, defineContexts } from '../../src/data/index.js';
import { runHooks } from '../../src/runtime/index.js';
import { createTools, defineTools } from '../../src/tools/index.js';
import { createLlm } from '../../src/llm/index.js';
import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type { RunningLlm } from '../../src/llm/index.js';
import type { ConfigurableModel, ModelConfig, ModelResponse } from '@zelkovajs/adapter-kit/contracts';
import { createIdentity } from '../../src/identity/index.js';
import { stepEncContext } from '../../src/runtime/index.js';
import type { Router } from '../../src/runtime/index.js';
import { createWaitStore } from '../../src/runtime/waits.js';
import { openSystemStore } from '../../src/store/index.js';

import { CONSOLE_SETTING_DEFAULTS, INTERNAL_MESSAGE, MAX_WAIT_SECONDS, resolveConsoleSettings, resolveServerSettings } from '../../src/server/index.js';
import type { RunningServer, ServerOptions } from '../../src/server/index.js';
import { INDEX_HTML, PASSWORD, PUBLIC_URL, cookiesOf, newServerHarness } from './support/harness.js';
import { ROUTE_DOCS } from '../../src/server/routes.js';
import { API, MCP, flow } from '../identity/support/oauth.js';
import type { ServerHarness } from './support/harness.js';

const ids = createIdGenerator(systemClock);

// The tests share one harness, because each harness starts an embedded database and
// hashes two passwords. So each test reads only the rows and the lines that it made.
let shared: Promise<ServerHarness> | undefined;

afterAll(async () => {
  await (await shared)?.close();
});

function open(): Promise<ServerHarness> {
  shared ??= newServerHarness();
  return shared;
}

interface Send {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';
  cookie?: string;
  origin?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
  server?: RunningServer;
}

/** Sends a request through `inject`, as the console sends it: with the session cookie and the console's origin. */
async function send(h: ServerHarness, url: string, options: Send = {}) {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie !== undefined) headers['cookie'] = options.cookie;
  const origin = options.origin === undefined ? PUBLIC_URL : options.origin;
  if (origin !== null) headers['origin'] = origin;
  if (options.body !== undefined) headers['content-type'] ??= 'application/json';
  return (options.server ?? h.server).fastify.inject({
    method,
    url,
    headers,
    ...(options.body !== undefined
      ? { payload: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }
      : {}),
  });
}

async function startRun(h: ServerHarness, cookie = h.alice.cookie): Promise<RunId> {
  const response = await send(h, '/v1/workflows/monthly-sales-report/runs', {
    method: 'POST',
    cookie,
    body: { input: { month: '2026-10' } },
  });
  expect(response.statusCode).toBe(202);
  return response.json<{ id: RunId }>().id;
}

async function count(h: ServerHarness, table: string): Promise<number> {
  const { rows } = await h.pg.query<{ n: number }>(`select count(*)::int as n from ${table}`);
  return rows[0]?.n ?? 0;
}

describe('entry points acceptance tests', () => {
  it('a signed-in person starts a workflow: 202 with Location, trigger api, via session', async () => {
    const h = await open();
    const response = await send(h, '/v1/workflows/monthly-sales-report/runs', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { input: { month: '2026-10' } },
    });
    expect(response.statusCode).toBe(202);
    const run = response.json<{ id: RunId; status: string; trigger: string }>();
    expect(response.headers['location']).toBe(`/v1/runs/${run.id}`);
    expect(run).toMatchObject({ workflow: 'monthly-sales-report', status: 'queued', trigger: 'api' });

    const { rows } = await h.pg.query<{ trigger: string; caller: { via: { kind: string } }; caller_account_id: string }>(
      'select trigger, caller, caller_account_id from runs where id = $1',
      [run.id],
    );
    expect(rows[0]?.trigger).toBe('api');
    expect(rows[0]?.caller.via.kind).toBe('session');
    expect(rows[0]?.caller_account_id).toBe(h.alice.id);
    expect(h.executor.enqueued.map((queued) => queued.runId)).toContain(run.id);
  });

  it('the same request with Idempotency-Key k1 answers 202, then 200 with the same run ID', async () => {
    const h = await open();
    const key = `k1-${ids('req')}`;
    const post = (input: unknown) =>
      send(h, '/v1/workflows/monthly-sales-report/runs', {
        method: 'POST',
        cookie: h.alice.cookie,
        headers: { 'idempotency-key': key },
        body: { input },
      });
    const first = await post({ month: '2026-10' });
    expect(first.statusCode).toBe(202);
    const id = first.json<{ id: RunId }>().id;
    const enqueued = h.executor.enqueued.filter((run) => run.runId === id).length;

    const second = await post({ month: '2026-10' });
    expect(second.statusCode).toBe(200);
    expect(second.headers['location']).toBe(`/v1/runs/${id}`);
    expect(second.json()).toMatchObject({ id, status: 'queued' });
    expect(h.executor.enqueued.filter((run) => run.runId === id).length).toBe(enqueued);
    const { rows } = await h.pg.query<{ n: number }>('select count(*)::int as n from runs where idempotency_key = $1', [key]);
    expect(rows[0]?.n).toBe(1);

    const other = await post({ month: '2026-11' });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: { code: 'conflict' } });
  });

  it('answers 400 invalid_input for an Idempotency-Key that is empty, too long or not printable ASCII', async () => {
    const h = await open();
    const runsBefore = await count(h, 'runs');
    for (const key of ['', 'x'.repeat(256), 'tab\tkey', 'caf\u00e9']) {
      const response = await send(h, '/v1/workflows/monthly-sales-report/runs', {
        method: 'POST',
        cookie: h.alice.cookie,
        headers: { 'idempotency-key': key },
        body: { input: { month: '2026-10' } },
      });
      expect(response.statusCode, JSON.stringify(key)).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'Idempotency-Key' } } });
    }
    expect(await count(h, 'runs')).toBe(runsBefore);
    const longest = await send(h, '/v1/workflows/monthly-sales-report/runs', {
      method: 'POST',
      cookie: h.alice.cookie,
      headers: { 'idempotency-key': `${ids('req')}${'~'.repeat(255)}`.slice(0, 255) },
      body: { input: { month: '2026-10' } },
    });
    expect(longest.statusCode).toBe(202);
  });

  it('a page on another origin with the cookie gets 403 origin, and no run exists', async () => {
    const h = await open();
    const url = '/v1/workflows/monthly-sales-report/runs';
    const body = { input: { month: '2026-10' } };
    const runsBefore = await count(h, 'runs');
    const other = await send(h, url, { method: 'POST', cookie: h.alice.cookie, origin: 'https://evil.example', body });
    expect(other.statusCode).toBe(403);
    expect(other.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'origin' } } });

    const none = await send(h, url, { method: 'POST', cookie: h.alice.cookie, origin: null, body });
    expect(none.statusCode).toBe(403);
    expect(none.json()).toMatchObject({ error: { details: { reason: 'origin' } } });
    expect(await count(h, 'runs')).toBe(runsBefore);
  });

  it('GET /v1/runs/{id}?wait=30 answers when the run finishes after 3 seconds', async () => {
    const h = await open();
    const id = await startRun(h);
    const queued = h.executor.enqueued.find((run) => run.runId === id);
    if (queued === undefined) throw new Error('The run is not in the executor.');

    const before = Date.now();
    const timer = setTimeout(() => void h.executor.succeed(queued, { draft: 'done' }), 3_000);
    try {
      const response = await send(h, `/v1/runs/${id}?wait=30`, { cookie: h.alice.cookie });
      const elapsed = Date.now() - before;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id, status: 'succeeded', result: { draft: 'done' } });
      expect(elapsed).toBeGreaterThanOrEqual(2_900);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('GET /v1/runs/{id} shows runs.restricted_models and runs.restricted_contexts', async () => {
    const h = await open();
    const id = await startRun(h);
    const before = await send(h, `/v1/runs/${id}`, { cookie: h.alice.cookie });
    expect(before.json()).toMatchObject({ id, restrictedModels: null, restrictedContexts: null });

    await h.pg.query(
      `update runs set restricted_models = '{private}', restricted_contexts = '[{"name":"crm","models":["private"]}]' where id = $1`,
      [id],
    );
    const after = await send(h, `/v1/runs/${id}`, { cookie: h.alice.cookie });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({ id, restrictedModels: ['private'], restrictedContexts: [{ name: 'crm', models: ['private'] }] });
  });

  it('GET /v1/runs/{id}?wait=30&status=queued answers soon after a queued run starts', async () => {
    const h = await open();
    const id = await startRun(h);
    const before = Date.now();
    const timer = setTimeout(() => void h.executor.host.records.transition({ id, from: 'queued', to: 'running' }), 1_000);
    try {
      const response = await send(h, `/v1/runs/${id}?wait=30&status=queued`, { cookie: h.alice.cookie });
      const elapsed = Date.now() - before;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id, status: 'running' });
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(4_000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('GET /v1/runs/{id}?wait without status still waits past the start of a run', async () => {
    const h = await open();
    const id = await startRun(h);
    const before = Date.now();
    const timer = setTimeout(() => void h.executor.host.records.transition({ id, from: 'queued', to: 'running' }), 500);
    try {
      const response = await send(h, `/v1/runs/${id}?wait=3`, { cookie: h.alice.cookie });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id, status: 'running' });
      expect(Date.now() - before).toBeGreaterThanOrEqual(2_900);
    } finally {
      clearTimeout(timer);
    }
  });

  it('refuses a ?status that is not a run status', async () => {
    const h = await open();
    const id = await startRun(h);
    const response = await send(h, `/v1/runs/${id}?wait=30&status=done`, { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
  });

  it('Bob reads Alice run and gets 404, the same as for a run that does not exist', async () => {
    const h = await open();
    const id = await startRun(h);
    const missing = ids('run');

    const alice = await send(h, `/v1/runs/${id}`, { cookie: h.alice.cookie });
    expect(alice.statusCode).toBe(200);

    const theirs = await send(h, `/v1/runs/${id}`, { cookie: h.bob.cookie });
    const nothing = await send(h, `/v1/runs/${missing}`, { cookie: h.bob.cookie });
    expect(theirs.statusCode).toBe(404);
    expect(nothing.statusCode).toBe(404);
    const shape = (body: { error: Record<string, unknown> }) => {
      const rest = { ...body.error };
      delete rest['requestId'];
      delete rest['runId'];
      return rest;
    };
    expect(shape(theirs.json())).toEqual(shape(nothing.json()));
    expect(theirs.json()).toEqual({ error: { code: 'not_found', requestId: theirs.headers['zelkova-request-id'], runId: id } });
  });

  it('a caller allowed two of five workflows sees the same two in GET /v1/workflows', async () => {
    const h = await open();
    const response = await send(h, '/v1/workflows', { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: { name: string; version: number; inputSchema: object; diagram?: object }[]; next?: string }>();
    expect(body.items.map((workflow) => workflow.name)).toEqual(['monthly-sales-report', 'weekly-digest']);
    expect(body.next).toBeUndefined();
    expect(body.items[0]).toMatchObject({ version: 1, description: 'Drafts the sales report.' });
    expect(body.items[0]?.inputSchema).toMatchObject({ type: 'object' });
    // Only the digest has a section in its code. No run of it exists.
    expect(body.items.map(({ diagram }) => diagram)).toEqual([undefined, { sections: ['Write'], arrows: [{ from: 0, to: 1 }, { from: 1, to: 2 }] }]);
  });

  it('after close, /readyz answers 503 at once, and the request in flight completes', async () => {
    const h = await open();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const slow: Router = {
      startable: (caller) => h.runtime.router.startable(caller),
      async submit(request) {
        entered();
        await gate;
        return h.runtime.router.submit(request);
      },
    };
    const server = h.serverWith({ router: slow, host: '127.0.0.1', settings: { publicUrl: PUBLIC_URL, port: 0 } });
    await server.listen();
    const { port } = server.fastify.server.address() as AddressInfo;

    const body = JSON.stringify({ input: { month: '2026-10' } });
    const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/workflows/monthly-sales-report/runs',
          headers: {
            cookie: h.alice.cookie,
            origin: PUBLIC_URL,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => {
            text += chunk.toString('utf8');
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    await inFlight;

    const closed = server.close();
    // Fastify refuses `inject` while it closes. A load balancer still holds an open
    // connection, so the probe goes straight to the request handler of the server.
    const probe = await inject(server.fastify.routing.bind(server.fastify), { method: 'GET', url: '/readyz' });
    expect(probe.statusCode).toBe(503);
    expect(probe.json()).toMatchObject({ status: 'not ready', checks: { shutdown: 'shutting down' } });

    release();
    const result = await answer;
    expect(result.status).toBe(202);
    expect(JSON.parse(result.body)).toMatchObject({ status: 'queued', trigger: 'api' });
    await closed;
  });

  it('closes at once after a client aborts a long poll and keeps a connection that sent no request (#460)', async () => {
    const h = await open();
    const id = await startRun(h);
    const server = h.serverWith({ host: '127.0.0.1', settings: { publicUrl: PUBLIC_URL, port: 0, shutdownGrace: '30s' } });
    await server.listen();
    const { port } = server.fastify.server.address() as AddressInfo;
    const call = (path: string, headers: Record<string, string>, agent: Agent) =>
      httpRequest({ host: '127.0.0.1', port, path, headers, agent });
    const agent = new Agent({ keepAlive: true });

    // 1. A long poll is open. The client aborts it.
    const poll = call(`/v1/runs/${id}?wait=30`, { cookie: h.alice.cookie, origin: PUBLIC_URL }, agent);
    poll.on('error', () => {});
    poll.end();
    await new Promise((resolve) => setTimeout(resolve, 100));
    poll.destroy();

    // 2. A revoked adapter credential gets 401 on a keep-alive connection. The HTTP client
    //    also keeps a connection that sends no request, as the pool of fetch can do.
    const refused = await new Promise<number>((resolve, reject) => {
      const req = call('/v1/me', { authorization: 'Bearer zka_revoked' }, agent);
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
    expect(refused).toBe(401);
    const unused = connect(port, '127.0.0.1');
    await new Promise((resolve) => unused.once('connect', resolve));

    // 3. The close does not wait for server.shutdownGrace.
    const started = Date.now();
    const closed = await Promise.race([
      server.close().then(() => 'closed'),
      new Promise((resolve) => setTimeout(resolve, 5_000, 'waits')),
    ]);
    server.fastify.server.closeAllConnections();
    agent.destroy();
    unused.destroy();
    expect(closed).toBe('closed');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('the access log line has the route pattern and IDs but no body, query value or header value', async () => {
    const h = await open();
    const marker = 'MARKER-7f3a';
    const id = await startRun(h);
    const got = await send(h, `/v1/runs/${id}?wait=0&note=${marker}`, { cookie: h.alice.cookie, headers: { 'x-note': marker } });
    const refused = await send(h, '/v1/workflows/monthly-sales-report/runs', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { input: { month: marker } },
    });

    const lineOf = (requestId: unknown) => h.lines.find((line) => line['msg'] === 'request' && line['requestId'] === requestId);
    const read = lineOf(got.headers['zelkova-request-id']);
    expect(read).toMatchObject({ method: 'GET', route: '/v1/runs/:id', status: 200, accountId: h.alice.id });
    expect(read?.['requestId']).toMatch(/^req_/);
    expect(typeof read?.['durationMs']).toBe('number');
    expect(lineOf(refused.headers['zelkova-request-id'])).toMatchObject({
      method: 'POST',
      route: '/v1/workflows/:name/runs',
      status: 400,
    });

    const text = JSON.stringify(h.lines);
    expect(text).not.toContain(marker);
    expect(text).not.toContain(id);
    expect(text).not.toContain(h.alice.cookie.split('=')[1] ?? h.alice.cookie);
    expect(text).not.toContain('2026-10');
  });
});

describe('metrics', () => {
  it('records each answered request with the route pattern and no ID', async () => {
    const h = await open();
    const records: HttpRequestRecord[] = [];
    const server = h.serverWith({ metrics: { httpRequest: (record) => records.push(record) } });
    const id = await startRun(h);
    await send(h, `/v1/runs/${id}?wait=0`, { cookie: h.alice.cookie, server });
    await send(h, '/v1/workflows', { server });

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ method: 'GET', route: '/v1/runs/:id', status: 200 });
    expect(records[1]).toMatchObject({ method: 'GET', route: '/v1/workflows', status: 401 });
    expect(typeof records[0]?.durationMs).toBe('number');
    expect(JSON.stringify(records)).not.toContain(id);
  });
});

describe('the common rules of /v1', () => {
  it('sends the request ID and Cache-Control: no-store on each response', async () => {
    const h = await open();
    const ok = await send(h, '/v1/workflows', { cookie: h.alice.cookie });
    const denied = await send(h, '/v1/workflows');
    for (const response of [ok, denied]) {
      expect(response.headers['zelkova-request-id']).toMatch(/^req_/);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
    expect(ok.headers['zelkova-request-id']).not.toBe(denied.headers['zelkova-request-id']);
  });

  it('does not take the request ID from the client', async () => {
    const h = await open();
    const response = await send(h, '/v1/workflows', { cookie: h.alice.cookie, headers: { 'zelkova-request-id': 'req_evil' } });
    expect(response.headers['zelkova-request-id']).not.toBe('req_evil');
  });

  it('answers 401 unauthenticated with WWW-Authenticate: Bearer without a credential', async () => {
    const h = await open();
    const response = await send(h, '/v1/runs');
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    const body = response.json<{ error: { code: string; requestId: string; message: string } }>();
    expect(body.error.code).toBe('unauthenticated');
    expect(body.error.requestId).toBe(response.headers['zelkova-request-id']);
    expect(typeof body.error.message).toBe('string');
  });

  it('refuses an Authorization header that is not a Bearer token', async () => {
    const h = await open();
    for (const authorization of ['Basic YWxpY2U6c2VjcmV0']) {
      const response = await send(h, '/v1/runs', { cookie: h.alice.cookie, headers: { authorization } });
      expect(response.statusCode, authorization).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'unauthenticated', details: { reason: 'unsupported_credential' } } });
    }
  });

  it('answers not_found for an unknown /v1 path, also with the console', async () => {
    const h = await open();
    for (const method of ['GET', 'POST'] as const) {
      const response = await send(h, '/v1/nothing-here', { method, cookie: h.alice.cookie });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'not_found' } });
    }
  });

  it('answers 413 invalid_input for a body over server.maxBodyBytes', async () => {
    const h = await open();
    const runsBefore = await count(h, 'runs');
    const server = h.serverWith({ settings: { publicUrl: PUBLIC_URL, maxBodyBytes: 64 } });
    const response = await send(h, '/v1/workflows/monthly-sales-report/runs', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { input: { month: '2026-10', padding: 'x'.repeat(200) } },
      server,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input', details: { reason: 'too_large' } } });
    expect(await count(h, 'runs')).toBe(runsBefore);
  });

  it('answers 400 invalid_input for a body that is not JSON', async () => {
    const h = await open();
    const response = await send(h, '/v1/workflows/monthly-sales-report/runs', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: '{"input": ',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
  });

  it('answers invalid_input when the path, the query or the body does not match the schema', async () => {
    const h = await open();
    const cookie = h.alice.cookie;
    const badName = await send(h, '/v1/workflows/Not_A_Name/runs', { method: 'POST', cookie, body: { input: {} } });
    expect(badName.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'path' } } });
    const extra = await send(h, '/v1/workflows/weekly-digest/runs', { method: 'POST', cookie, body: { input: {}, other: 1 } });
    expect(extra.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'body' } } });
    const limit = await send(h, '/v1/runs?limit=500', { cookie });
    expect(limit.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'query' } } });
    const wait = await send(h, `/v1/runs/${ids('run')}?wait=soon`, { cookie });
    expect(wait.statusCode).toBe(400);
    const input = await send(h, '/v1/workflows/monthly-sales-report/runs', { method: 'POST', cookie, body: { input: { month: 'x' } } });
    expect(input.statusCode).toBe(400);
  });

  it('answers 404 for a workflow that the caller may not start or that does not exist', async () => {
    const h = await open();
    const missing = await send(h, '/v1/workflows/no-such-workflow/runs', { method: 'POST', cookie: h.alice.cookie, body: { input: {} } });
    expect(missing.statusCode).toBe(404);
    const denied = await send(h, '/v1/workflows/payroll/runs', { method: 'POST', cookie: h.alice.cookie, body: { input: {} } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['finance:run'] } } });
  });

  it('lists runs as items and next, and reads the next page with the cursor', async () => {
    const h = await open();
    const first = await startRun(h);
    const second = await startRun(h);
    await startRun(h, h.bob.cookie);

    const page = await send(h, '/v1/runs?limit=1', { cookie: h.alice.cookie });
    const body = page.json<{ items: { id: string }[]; next?: string }>();
    expect(body.items.map((run) => run.id)).toEqual([second]);
    expect(typeof body.next).toBe('string');
    const rest = await send(h, `/v1/runs?limit=1&cursor=${body.next}`, { cookie: h.alice.cookie });
    expect(rest.json<{ items: { id: string }[] }>().items.map((run) => run.id)).toEqual([first]);

    const all = await send(h, '/v1/runs?all=true', { cookie: h.bob.cookie });
    expect(all.statusCode).toBe(403);
  });

  it('treats ?wait over 30 as 30', async () => {
    const h = await open();
    const id = await startRun(h);
    const asked: number[] = [];
    const server = h.serverWith({
      runs: {
        ...h.runtime.runs,
        settle: async (caller: Caller, runId: RunId, ms: number) => {
          asked.push(ms);
          return h.runtime.runs.get(caller, runId);
        },
      },
    });
    const response = await send(h, `/v1/runs/${id}?wait=600`, { cookie: h.alice.cookie, server });
    expect(response.statusCode).toBe(200);
    expect(asked).toEqual([MAX_WAIT_SECONDS * 1_000]);
  });

  it('ends a long poll at once with the current state when the server closes', async () => {
    const h = await open();
    const id = await startRun(h);
    const server = h.serverWith({ host: '127.0.0.1', settings: { publicUrl: PUBLIC_URL, port: 0 } });
    await server.listen();
    const { port } = server.fastify.server.address() as AddressInfo;
    const before = Date.now();
    const poll = fetch(`http://127.0.0.1:${port}/v1/runs/${id}?wait=30`, { headers: { cookie: h.alice.cookie } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await server.close();
    const response = await poll;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, status: 'queued' });
    expect(Date.now() - before).toBeLessThan(5_000);
  });

  it('gives a generic message for an internal error and writes the real one to the log', async () => {
    const h = await open();
    const broken: Router = {
      startable: () => Promise.reject(new TypeError('secret detail 42')),
      submit: (request) => h.runtime.router.submit(request),
    };
    const server = h.serverWith({ router: broken });
    const response = await send(h, '/v1/workflows', { cookie: h.alice.cookie, server });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: 'internal', message: INTERNAL_MESSAGE, requestId: response.headers['zelkova-request-id'] },
    });
    const requestId = response.headers['zelkova-request-id'];
    expect(h.lines.find((line) => line['level'] === 'error' && line['requestId'] === requestId)).toMatchObject({
      error: 'secret detail 42',
    });
  });
});

describe('GET /v1/me', () => {
  it('returns the account and the explanation of its permissions', async () => {
    const h = await open();
    const response = await send(h, '/v1/me', { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ account: object; via: string; access: { permissions: string[] } }>();
    expect(body.account).toEqual({
      id: h.alice.id,
      kind: 'person',
      displayName: 'Alice',
      email: 'alice@example.com',
      serviceName: null,
      status: 'active',
      systemRole: 'owner',
      appRoles: ['reporter'],
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
    expect(body.via).toBe('session');
    expect(body.access.permissions).toContain('reports:run');
    expect(body.access.permissions).toContain('zelkova:secrets');
  });

  it('returns the displayName and the email of the owner after a sign-in with a password', async () => {
    const h = await open();
    const signIn = await send(h, '/auth/sign-in/email', {
      method: 'POST',
      body: { email: 'alice@example.com', password: PASSWORD },
    });
    expect(signIn.statusCode).toBe(200);
    const response = await send(h, '/v1/me', { cookie: cookiesOf(signIn.headers['set-cookie']) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      account: { id: h.alice.id, displayName: 'Alice', email: 'alice@example.com', systemRole: 'owner' },
    });
  });

  it('returns the links of console.links, and no link without the setting', async () => {
    const h = await open();
    expect((await send(h, '/v1/me', { cookie: h.alice.cookie })).json()).toMatchObject({ console: { links: [] } });
    const links = [
      { label: 'Services', href: '/services/' },
      { label: 'Handbook', href: 'https://handbook.example.com/zelkova' },
    ];
    const server = h.serverWith({ console: { links } });
    const response = await send(h, '/v1/me', { cookie: h.alice.cookie, server });
    expect(response.json<{ console: unknown }>().console).toEqual({ links, linkProviders: [] });
  });

  it('returns only the fields of the Account contract', async () => {
    const h = await open();
    const response = await send(h, '/v1/me', { cookie: h.alice.cookie });
    expect(Object.keys(response.json<{ account: object }>().account).sort()).toEqual(
      ['appRoles', 'createdAt', 'displayName', 'email', 'id', 'kind', 'serviceName', 'status', 'systemRole'],
    );
  });
});

describe('the grant endpoints of /v1/me', () => {
  /** A grant row for the account. The consent writes it in the real flow. */
  async function grantOf(h: ServerHarness, accountId: string, clientId: string): Promise<string> {
    const id = ids('grant');
    await h.pg.query(`insert into client_grants (id, account_id, oauth_client_id, client_name, scope) values ($1, $2, $3, 'Claude', $4)`, [
      id,
      accountId,
      clientId,
      ['reports:run'],
    ]);
    return id;
  }

  it('lists the grants of the caller and revokes one with 204', async () => {
    const h = await open();
    const clientId = `https://clients.zelkova.test/${ids('req')}.json`;
    const id = await grantOf(h, h.alice.id, clientId);
    await grantOf(h, h.bob.id, clientId);

    const listed = await send(h, '/v1/me/grants', { cookie: h.alice.cookie });
    expect(listed.statusCode).toBe(200);
    const items = listed.json<{ items: { id: string; accountId: string }[] }>().items.filter((g) => g.id === id);
    expect(items).toEqual([
      {
        id,
        accountId: h.alice.id,
        clientId,
        clientName: 'Claude',
        scope: ['reports:run'],
        createdAt: expect.any(String),
        lastUsedAt: null,
        revokedAt: null,
      },
    ]);
    expect(listed.json<{ items: { accountId: string }[] }>().items.every((g) => g.accountId === h.alice.id)).toBe(true);

    const revoked = await send(h, `/v1/me/grants/${id}`, { method: 'DELETE', cookie: h.alice.cookie });
    expect(revoked.statusCode).toBe(204);
    const { rows } = await h.pg.query<{ revoked_by: string }>('select revoked_by from client_grants where id = $1', [id]);
    expect(rows).toEqual([{ revoked_by: h.alice.id }]);
  });

  it('answers 404 when Bob revokes a grant of Alice', async () => {
    const h = await open();
    const id = await grantOf(h, h.alice.id, `https://clients.zelkova.test/${ids('req')}.json`);
    const response = await send(h, `/v1/me/grants/${id}`, { method: 'DELETE', cookie: h.bob.cookie });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('refuses an OAuth client with 403 and details.reason session_required', async () => {
    const h = await open();
    const id = await grantOf(h, h.alice.id, `https://clients.zelkova.test/${ids('req')}.json`);
    const grant: Caller = {
      accountId: h.alice.id,
      accountKind: 'person',
      via: { kind: 'grant', grantId: id as GrantId, clientName: 'Claude' },
    };
    const server = h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    for (const [method, url] of [['GET', '/v1/me/grants'], ['DELETE', `/v1/me/grants/${id}`]] as const) {
      const response = await send(h, url, { method, server });
      expect(response.statusCode, url).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
    }
  });
});

describe('the secrets endpoints', () => {
  it('stores the reference, lists, reloads and deletes a secret, and never returns a value', async () => {
    const h = await open();
    const cookie = h.alice.cookie;
    h.secretStore.set('vault/crm', 'postgres-password-123');
    const put = await send(h, '/v1/admin/secrets/connection.crm-db', {
      method: 'PUT',
      cookie,
      body: { ref: 'vault/crm' },
    });
    expect(put.statusCode).toBe(204);
    expect(await h.store.secrets.use('connection.crm-db')).toBe('postgres-password-123');

    const list = await send(h, '/v1/admin/secrets', { cookie });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain('postgres-password-123');
    const body = list.json<{ items: { name: string }[]; store: unknown }>();
    const item = body.items.find((secret) => secret.name === 'connection.crm-db');
    expect(item).toMatchObject({
      ref: 'vault/crm',
      updatedBy: h.alice.id,
      hasValue: true,
      lastRead: { code: null },
    });
    expect(item).not.toHaveProperty('kind');
    expect(body.store).toMatchObject({ id: 'fake', state: 'ok', code: null });

    h.secretStore.set('vault/crm', 'postgres-password-456');
    const reload = await send(h, '/v1/admin/secrets/reload', { method: 'POST', cookie });
    expect(reload.statusCode).toBe(200);
    expect(reload.json()).toEqual({ changed: ['connection.crm-db'] });
    expect(reload.body).not.toContain('postgres-password');

    const removed = await send(h, '/v1/admin/secrets/connection.crm-db', { method: 'DELETE', cookie });
    expect(removed.statusCode).toBe(204);
    const again = await send(h, '/v1/admin/secrets/connection.crm-db', { method: 'DELETE', cookie });
    expect(again.statusCode).toBe(404);
  });

  it('refuses a body with a value, and says that the value goes in the secret store', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/secrets/connection.crm-db', {
      method: 'PUT',
      cookie: h.alice.cookie,
      body: { value: 'postgres-password-123' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input', message: expect.stringContaining('secret store') } });
    expect(response.body).not.toContain('postgres-password-123');
    expect((await h.store.secrets.list()).map((secret) => secret.name)).not.toContain('connection.crm-db');
  });

  it('#883: refuses a body with the old field kind, and stores nothing', async () => {
    const h = await open();
    h.secretStore.set('vault/crm', 'postgres-password-123');
    const response = await send(h, '/v1/admin/secrets/connection.crm-db', {
      method: 'PUT',
      cookie: h.alice.cookie,
      body: { kind: 'connection', ref: 'vault/crm' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
    expect((await h.store.secrets.list()).map((secret) => secret.name)).not.toContain('connection.crm-db');
  });

  it('refuses a body with both a ref and a value, or with neither', async () => {
    const h = await open();
    for (const body of [{ ref: 'vault/crm', value: 'postgres-password-123' }, {}]) {
      const response = await send(h, '/v1/admin/secrets/connection.crm-db', { method: 'PUT', cookie: h.alice.cookie, body });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
      expect(response.body).not.toContain('postgres-password-123');
    }
  });

  it('the database store takes the value, never returns it, and refuses a ref', async () => {
    const h = await open();
    const cookie = h.alice.cookie;
    const marker = 'MARKER-api-db-password';
    const store = await openSystemStore({ ...h.storeOptions, secretStore: 'database' });
    store.attachLogger(h.logger);
    const server = h.serverWith({ store });
    try {
      const refused = await send(h, '/v1/admin/secrets/connection.api-db', { method: 'PUT', server, cookie, body: { ref: 'vault/api' } });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ error: { code: 'invalid_input', message: expect.stringContaining('keeps the value') } });
      expect((await store.secrets.list()).map((secret) => secret.name)).not.toContain('connection.api-db');

      const put = await send(h, '/v1/admin/secrets/connection.api-db', { method: 'PUT', server, cookie, body: { value: marker } });
      expect(put.statusCode).toBe(204);
      expect(put.body).not.toContain(marker);
      expect(await store.secrets.use('connection.api-db')).toBe(marker);

      const list = await send(h, '/v1/admin/secrets', { server, cookie });
      expect(list.body).not.toContain(marker);
      const body = list.json<{ items: { name: string }[]; store: unknown }>();
      expect(body.items.find((item) => item.name === 'connection.api-db')).toMatchObject({
        ref: 'connection.api-db',
        hasValue: true,
        lastRead: { code: null, reason: null },
      });
      expect(body.store).toMatchObject({ id: 'database', state: 'ok' });
      await h.logger.flush();
      expect(JSON.stringify((await h.pg.query('select * from logs')).rows)).not.toContain(marker);

      const removed = await send(h, '/v1/admin/secrets/connection.api-db', { method: 'DELETE', server, cookie });
      expect(removed.statusCode).toBe(204);
      expect((await h.pg.query(`select name from secrets where name = 'connection.api-db'`)).rows).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('answers the code of a reload that fails as a whole', async () => {
    const h = await open();
    const cookie = h.alice.cookie;
    h.secretStore.set('vault/billing', 'billing-password');
    const put = await send(h, '/v1/admin/secrets/connection.billing-db', { method: 'PUT', cookie, body: { ref: 'vault/billing' } });
    expect(put.statusCode).toBe(204);
    h.secretStore.reachable = false;
    try {
      const response = await send(h, '/v1/admin/secrets/reload', { method: 'POST', cookie });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'source_unavailable' } });
      // The old value stays in use.
      expect(await h.store.secrets.use('connection.billing-db')).toBe('billing-password');
    } finally {
      h.secretStore.reachable = true;
      await send(h, '/v1/admin/secrets/connection.billing-db', { method: 'DELETE', cookie });
    }
  });

  it('refuses a member without zelkova:secrets', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/secrets', { cookie: h.bob.cookie });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:secrets'] } } });
  });

  it('refuses a caller without a session with details.reason session_required', async () => {
    const h = await open();
    const grant: Caller = {
      accountId: h.alice.id,
      accountKind: 'person',
      via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' },
    };
    const server = h.serverWith({
      identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } },
    });
    const response = await send(h, '/v1/admin/secrets', { server });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
  });

  it('refuses the kind internal, and lists no internal key', async () => {
    const h = await open();
    const cookie = h.alice.cookie;
    const kind = await send(h, '/v1/admin/secrets/model.default', { method: 'PUT', cookie, body: { kind: 'internal', ref: 'x' } });
    expect(kind.statusCode).toBe(400);
    const list = await send(h, '/v1/admin/secrets', { cookie });
    expect(list.body).not.toContain('identity.auth-secret');
    const remove = await send(h, '/v1/admin/secrets/identity.auth-secret', { method: 'DELETE', cookie });
    expect(remove.statusCode).toBe(404);
  });
});

describe('GET /v1/admin/logs', () => {
  /**
   * Writes entries for this test only. Each one commits at once, so the query sees it.
   * Returns a `since` after each earlier entry of the shared harness.
   */
  async function entries(h: ServerHarness, list: NewLogEntry[]): Promise<string> {
    // `since` includes its millisecond, and an earlier entry, such as the request entry
    // of `startRun`, can have that millisecond. So wait for the next millisecond first.
    const earlier = Date.now();
    while (Date.now() <= earlier) await new Promise((resolve) => setTimeout(resolve, 1));
    const since = new Date().toISOString();
    for (const entry of list) await h.store.transaction((tx) => h.logger.writeInTx(tx, entry));
    return since;
  }

  it('returns the entries with each filter, newest first, and pages with next', async () => {
    const h = await open();
    const cookie = h.alice.cookie;
    const run = await startRun(h);
    const since = await entries(h, [
      { kind: 'admin', accountId: h.alice.id, outcome: 'ok', meta: { action: 'keys.rewrap' } },
      { kind: 'step', runId: run, accountId: h.alice.id, name: 'draft', outcome: 'ok', data: { draft: 'text' } },
      { kind: 'request', accountId: h.bob.id, outcome: 'ok' },
    ]);
    const read = async (query: string) => {
      const response = await send(h, `/v1/admin/logs?since=${encodeURIComponent(since)}&${query}`, { cookie });
      expect(response.statusCode).toBe(200);
      return response.json<LogPage>();
    };

    expect((await read('kind=admin')).items).toEqual([
      expect.objectContaining({ kind: 'admin', accountId: h.alice.id, meta: { action: 'keys.rewrap' } }),
    ]);
    // `kind` takes values with commas between them, or a repeated parameter.
    expect((await read('kind=admin,request')).items.map((item) => item.kind)).toEqual(['request', 'admin']);
    expect((await read('kind=admin&kind=request')).items.map((item) => item.kind)).toEqual(['request', 'admin']);
    expect((await read(`account=${h.bob.id}&kind=request`)).items.map((item) => item.accountId)).toEqual([h.bob.id]);
    const ofRun = await read(`run=${run}&kind=step`);
    expect(ofRun.items).toEqual([expect.objectContaining({ runId: run, name: 'draft', data: { draft: 'text' } })]);
    expect((await read(`until=${encodeURIComponent(since)}`)).items).toEqual([]);

    const first = await read('kind=admin,step,request&limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.next).toEqual(expect.any(String));
    const second = await read(`kind=admin,step,request&limit=2&cursor=${first.next!}`);
    expect(second.items.map((item) => item.kind)).toEqual(['admin']);
    expect(second.next).toBeUndefined();
  });

  it('the workflow filter gives the entries of the runs of one workflow, with the entries that the router writes', async () => {
    const h = await open();
    const since = new Date().toISOString();
    const run = await startRun(h);
    await entries(h, [{ kind: 'step', runId: run, workflow: 'invoice-reminder', outcome: 'ok' }]);
    await h.logger.flush();
    const read = async (workflow: string) => {
      const response = await send(h, `/v1/admin/logs?since=${encodeURIComponent(since)}&workflow=${workflow}`, { cookie: h.alice.cookie });
      expect(response.statusCode).toBe(200);
      return response.json<LogPage>().items;
    };

    const report = await read('monthly-sales-report');
    expect(report.map((item) => item.kind)).toEqual(expect.arrayContaining(['request', 'run.state']));
    expect(report.every((item) => item.runId === run && item.workflow === 'monthly-sales-report')).toBe(true);
    expect((await read('invoice-reminder')).map((item) => item.kind)).toEqual(['step']);
  });

  it('refuses a member without zelkova:logs, and records the denial as an access.denied entry', async () => {
    const h = await open();
    const since = new Date().toISOString();
    const response = await send(h, '/v1/admin/logs', { cookie: h.bob.cookie });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:logs'] } } });

    await h.logger.flush();
    const denied = await send(h, `/v1/admin/logs?kind=access.denied&account=${h.bob.id}&since=${encodeURIComponent(since)}`, {
      cookie: h.alice.cookie,
    });
    expect(denied.json<LogPage>().items).toEqual([expect.objectContaining({ kind: 'access.denied', accountId: h.bob.id })]);
  });

  it('gives the starter the logs of the run, and not_found for a run of a different account', async () => {
    const h = await open();
    const own = await startRun(h, h.bob.cookie);
    const other = await startRun(h);
    await entries(h, [{ kind: 'step', runId: own, outcome: 'ok', data: { mine: true } }]);

    const mine = await send(h, `/v1/admin/logs?run=${own}&kind=step`, { cookie: h.bob.cookie });
    expect(mine.statusCode).toBe(200);
    expect(mine.json<LogPage>().items).toEqual([expect.objectContaining({ runId: own, data: { mine: true } })]);

    const theirs = await send(h, `/v1/admin/logs?run=${other}`, { cookie: h.bob.cookie });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.json()).toMatchObject({ error: { code: 'not_found', runId: other } });
  });

  it('refuses a caller without a session with details.reason session_required', async () => {
    const h = await open();
    const grant: Caller = {
      accountId: h.alice.id,
      accountKind: 'person',
      via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' },
    };
    const server = h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    const response = await send(h, '/v1/admin/logs', { server });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
  });

  it.each(['kind=nope', 'kind=', 'since=yesterday', 'limit=0', 'limit=201', 'account=run_x', 'cursor=abc', 'workflow=Not%20a%20name'])(
    'answers 400 invalid_input for %s',
    async (query) => {
      const h = await open();
      const response = await send(h, `/v1/admin/logs?${query}`, { cookie: h.alice.cookie });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
    },
  );
});

describe('GET /v1/runs/{id}/logs', () => {
  async function entries(h: ServerHarness, list: NewLogEntry[]): Promise<void> {
    for (const entry of list) await h.store.transaction((tx) => h.logger.writeInTx(tx, entry));
  }

  it('returns the entries of the run to its starter, newest first, and pages with next', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    const other = await startRun(h);
    await entries(h, [
      { kind: 'step', runId: run, accountId: h.bob.id, name: 'gather', outcome: 'ok', data: { rows: 3 } },
      { kind: 'step', runId: run, accountId: h.bob.id, name: 'draft', outcome: 'ok' },
      { kind: 'step', runId: other, accountId: h.alice.id, name: 'other', outcome: 'ok' },
    ]);

    const all = await send(h, `/v1/runs/${run}/logs`, { cookie: h.bob.cookie });
    expect(all.statusCode).toBe(200);
    const page = all.json<LogPage>();
    expect(page.items.every((item) => item.runId === run)).toBe(true);
    const steps = page.items.filter((item) => item.kind === 'step');
    expect(steps.map((item) => item.name)).toEqual(['draft', 'gather']);
    expect(steps[1]).toMatchObject({ data: { rows: 3 } });

    const first = await send(h, `/v1/runs/${run}/logs?limit=1`, { cookie: h.bob.cookie });
    const firstPage = first.json<LogPage>();
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.next).toEqual(expect.any(String));
    const second = await send(h, `/v1/runs/${run}/logs?limit=1&cursor=${firstPage.next!}`, { cookie: h.bob.cookie });
    expect(second.statusCode).toBe(200);
    expect(second.json<LogPage>().items[0]?.id).not.toBe(firstPage.items[0]?.id);
  });

  it('returns the entries of a run of a different account to an administrator in a session, with data', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    await entries(h, [{ kind: 'step', runId: run, accountId: h.bob.id, name: 'draft', outcome: 'ok', data: { draft: 'text' } }]);

    const response = await send(h, `/v1/runs/${run}/logs`, { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json<LogPage>().items).toContainEqual(expect.objectContaining({ runId: run, name: 'draft', data: { draft: 'text' } }));
  });

  it('answers 404 to a different member, the same as for a run that does not exist', async () => {
    const h = await open();
    const run = await startRun(h);
    const missing = ids('run');

    const theirs = await send(h, `/v1/runs/${run}/logs`, { cookie: h.bob.cookie });
    const nothing = await send(h, `/v1/runs/${missing}/logs`, { cookie: h.bob.cookie });
    expect(theirs.statusCode).toBe(404);
    expect(nothing.statusCode).toBe(404);
    expect(theirs.json()).toEqual({ error: { code: 'not_found', requestId: theirs.headers['zelkova-request-id'], runId: run } });
    expect(nothing.json()).toEqual({ error: { code: 'not_found', requestId: nothing.headers['zelkova-request-id'], runId: missing } });
  });

  it('without a session, answers 200 to the starter and 404 to an administrator of a different account', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    const grantOf = (accountId: typeof h.alice.id): Caller => ({
      accountId,
      accountKind: 'person',
      via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' },
    });
    const serverOf = (caller: Caller) => h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => caller } } });

    const starter = await send(h, `/v1/runs/${run}/logs`, { server: serverOf(grantOf(h.bob.id)) });
    expect(starter.statusCode).toBe(200);
    const admin = await send(h, `/v1/runs/${run}/logs`, { server: serverOf(grantOf(h.alice.id)) });
    expect(admin.statusCode).toBe(404);
    expect(admin.json()).toMatchObject({ error: { code: 'not_found', runId: run } });
  });

  it.each(['limit=0', 'limit=201', 'cursor=abc'])('answers 400 invalid_input for %s', async (query) => {
    const h = await open();
    const run = await startRun(h);
    const response = await send(h, `/v1/runs/${run}/logs?${query}`, { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
  });
});

describe('GET /v1/runs/{id}/steps', () => {
  /** Moves the run to running, and gives the test executor one step with two attempts. */
  async function withSteps(h: ServerHarness, run: RunId): Promise<void> {
    await h.runtime.records.transition({ id: run, from: 'queued', to: 'running' });
    const ok = await h.store.crypto.encrypt({ rows: 3 }, stepEncContext(run, 'gather#2'));
    h.executor.engineSteps.set(run, [
      { name: '$start', output: true, startedAtMs: 1_000, completedAtMs: 1_001 },
      { name: 'gather#1', output: { error: { code: 'source_unavailable', message: '' } }, startedAtMs: 1_002, completedAtMs: 1_003 },
      { name: 'DBOS.sleep', output: null, startedAtMs: 1_004, completedAtMs: 2_004 },
      { name: 'gather#2', output: { ok: ok.toString('base64') }, startedAtMs: 2_005, completedAtMs: 2_006 },
    ]);
  }

  const gather = {
    name: 'gather',
    status: 'completed',
    attempts: 2,
    startedAt: new Date(1_002).toISOString(),
    finishedAt: new Date(2_006).toISOString(),
    result: { rows: 3 },
  };

  it('returns the steps of the run to its starter', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    await withSteps(h, run);

    const response = await send(h, `/v1/runs/${run}/steps`, { cookie: h.bob.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json<StepList>()).toEqual({ items: [gather] });
  });

  it('returns the steps of a run of a different account to an administrator in a session', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    await withSteps(h, run);

    const response = await send(h, `/v1/runs/${run}/steps`, { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json<StepList>()).toEqual({ items: [gather] });
  });

  it('answers 404 to a caller who may answer the wait of the run, but sees the run', async () => {
    const h = await open();
    const run = await startRun(h);
    await withSteps(h, run);
    // Bob holds reports:run, so the rule lets him answer the wait of Alice's run.
    const waits = createWaitStore({ store: h.store, records: h.runtime.records, logger: h.logger, clock: systemClock });
    await waits.open({
      id: ids('wait') as WaitId,
      runId: run,
      name: 'approve',
      question: 'Approve the report?',
      answerSchema: { type: 'boolean' },
      answerableBy: { permission: 'reports:run', excludeStarter: true },
    });

    const visible = await send(h, `/v1/runs/${run}`, { cookie: h.bob.cookie });
    expect(visible.statusCode).toBe(200);
    expect(visible.json()).toMatchObject({ status: 'waiting', wait: { mayAnswer: true } });
    const response = await send(h, `/v1/runs/${run}/steps`, { cookie: h.bob.cookie });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'not_found', requestId: response.headers['zelkova-request-id'], runId: run } });
  });

  it('answers 404 to a different member, the same as for a run that does not exist', async () => {
    const h = await open();
    const run = await startRun(h);
    await withSteps(h, run);
    const missing = ids('run');

    const theirs = await send(h, `/v1/runs/${run}/steps`, { cookie: h.bob.cookie });
    const nothing = await send(h, `/v1/runs/${missing}/steps`, { cookie: h.bob.cookie });
    expect(theirs.statusCode).toBe(404);
    expect(nothing.statusCode).toBe(404);
    expect(theirs.json()).toEqual({ error: { code: 'not_found', requestId: theirs.headers['zelkova-request-id'], runId: run } });
    expect(nothing.json()).toEqual({ error: { code: 'not_found', requestId: nothing.headers['zelkova-request-id'], runId: missing } });
  });

  it('without a session, answers 200 to the starter and 404 to an administrator of a different account', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    await withSteps(h, run);
    const grantOf = (accountId: typeof h.alice.id): Caller => ({
      accountId,
      accountKind: 'person',
      via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' },
    });
    const serverOf = (caller: Caller) => h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => caller } } });

    const starter = await send(h, `/v1/runs/${run}/steps`, { server: serverOf(grantOf(h.bob.id)) });
    expect(starter.statusCode).toBe(200);
    expect(starter.json<StepList>().items).toHaveLength(1);
    const admin = await send(h, `/v1/runs/${run}/steps`, { server: serverOf(grantOf(h.alice.id)) });
    expect(admin.statusCode).toBe(404);
    expect(admin.json()).toMatchObject({ error: { code: 'not_found', runId: run } });
  });

  it('returns an empty list for a queued run', async () => {
    const h = await open();
    const run = await startRun(h);
    const response = await send(h, `/v1/runs/${run}/steps`, { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json<StepList>()).toEqual({ items: [] });
  });
});

describe('GET /v1/runs/{id}/sections', () => {
  it('returns the sections with the waits to the starter, without them to an approver, and 404 to a stranger', async () => {
    const h = await open();
    const run = await startRun(h);
    await h.runtime.records.transition({ id: run, from: 'queued', to: 'running' });
    const read = (cookie: string) => send(h, `/v1/runs/${run}/sections`, { cookie });
    const stranger = await read(h.bob.cookie);
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json()).toMatchObject({ error: { code: 'not_found', runId: run } });

    const waits = createWaitStore({ store: h.store, records: h.runtime.records, logger: h.logger, clock: systemClock });
    await waits.open({
      id: ids('wait') as WaitId,
      runId: run,
      name: 'mail/tool-1-1/approval',
      question: 'Send the mail?',
      answerSchema: { type: 'boolean' },
      answerableBy: { permission: 'reports:run', excludeStarter: true },
      tool: 'send_mail',
    });
    h.executor.engineSteps.set(run, [
      { name: '$section:1:start', output: { name: 'Load' } },
      { name: '$section:1:end', output: { ok: true } },
      { name: '$section:2:start', output: { name: 'Mail' } },
      { name: '$wait:mail/tool-1-1/approval#open', output: 'wait' },
    ]);
    const starter = await read(h.alice.cookie);
    expect(starter.statusCode).toBe(200);
    expect(starter.json<SectionList>()).toEqual({
      items: [
        { name: 'Load', status: 'completed', waits: [] },
        { name: 'Mail', status: 'waiting', waits: [{ name: 'mail/tool-1-1/approval', status: 'open', tool: 'send_mail' }] },
      ],
    });
    const approver = await read(h.bob.cookie);
    expect(approver.json<SectionList>()).toEqual({ items: [{ name: 'Load', status: 'completed' }, { name: 'Mail', status: 'waiting' }] });
  });
});

describe('the answer and cancel endpoints', () => {
  /** Starts a run as Alice, moves it to running, and opens a wait that only a different holder of reports:run may answer. */
  async function waitingRun(h: ServerHarness): Promise<{ run: RunId; waitId: WaitId }> {
    const run = await startRun(h);
    await h.runtime.records.transition({ id: run, from: 'queued', to: 'running' });
    const waits = createWaitStore({ store: h.store, records: h.runtime.records, logger: h.logger, clock: systemClock });
    const waitId = await waits.open({
      id: ids('wait') as WaitId,
      runId: run,
      name: 'approve',
      question: 'Approve the report?',
      answerSchema: { type: 'boolean' },
      answerableBy: { permission: 'reports:run', excludeStarter: true },
    });
    return { run, waitId };
  }

  const answer = (h: ServerHarness, run: RunId, body: unknown, options: Send = {}) =>
    send(h, `/v1/runs/${run}/answer`, { method: 'POST', cookie: h.bob.cookie, body, ...options });
  const cancel = (h: ServerHarness, run: RunId, body: unknown = {}, options: Send = {}) =>
    send(h, `/v1/runs/${run}/cancel`, { method: 'POST', cookie: h.alice.cookie, body, ...options });
  const waitStatus = async (h: ServerHarness, waitId: WaitId): Promise<string | undefined> => {
    const { rows } = await h.pg.query<{ status: string }>('select status from run_waits where id = $1', [waitId]);
    return rows[0]?.status;
  };

  it('lists the run under ?waiting=mine with mayAnswer for the answerer, and not for the starter', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    const mine = await send(h, '/v1/runs?waiting=mine', { cookie: h.bob.cookie });
    expect(mine.statusCode).toBe(200);
    const item = mine.json<RunPage>().items.find((view) => view.id === run);
    expect(item).toMatchObject({ status: 'waiting', wait: { id: waitId, question: 'Approve the report?', mayAnswer: true } });

    const starter = await send(h, '/v1/runs?waiting=mine', { cookie: h.alice.cookie });
    expect(starter.json<RunPage>().items.map((view) => view.id)).not.toContain(run);
    const read = await send(h, `/v1/runs/${run}`, { cookie: h.alice.cookie });
    expect(read.json()).toMatchObject({ status: 'waiting', wait: { id: waitId, mayAnswer: false } });
  });

  it('GET /v1/runs/{id}?wait=30 answers when the run starts to wait', async () => {
    const h = await open();
    const run = await startRun(h);
    await h.runtime.records.transition({ id: run, from: 'queued', to: 'running' });
    const waits = createWaitStore({ store: h.store, records: h.runtime.records, logger: h.logger, clock: systemClock });
    const before = Date.now();
    const timer = setTimeout(
      () =>
        void waits.open({
          id: ids('wait') as WaitId,
          runId: run,
          name: 'approve',
          question: 'Approve the report?',
          answerSchema: { type: 'boolean' },
          answerableBy: { permission: 'reports:run', excludeStarter: true },
        }),
      1_000,
    );
    try {
      const response = await send(h, `/v1/runs/${run}?wait=30`, { cookie: h.alice.cookie });
      const elapsed = Date.now() - before;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: run, status: 'waiting', wait: { name: 'approve', mayAnswer: false } });
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(4_000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('answers 200 with the run after an answer, and closes the wait', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    const response = await answer(h, run, { waitId, value: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: run });
    expect(await waitStatus(h, waitId)).toBe('answered');
  });

  it('answers 409 conflict to an answer for a wait that is not open', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    const unknown = await answer(h, run, { waitId: ids('wait'), value: true });
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json()).toMatchObject({ error: { code: 'conflict', runId: run } });

    expect((await answer(h, run, { waitId, value: true })).statusCode).toBe(200);
    const again = await answer(h, run, { waitId, value: false });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: { code: 'conflict' } });
  });

  it('answers 403 permission_denied to a caller that the rule of the wait does not allow', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    // The rule excludes the starter, so Alice may not answer the wait of her own run.
    const response = await answer(h, run, { waitId, value: true }, { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied' } });
    expect(await waitStatus(h, waitId)).toBe('open');
  });

  it('answers 400 invalid_input to a value that fails the schema, and to a body that is not valid', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    const wrong = await answer(h, run, { waitId, value: 'yes' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ error: { code: 'invalid_input' } });

    for (const body of [{ value: true }, { waitId, value: true, extra: 1 }, { waitId: '', value: true }]) {
      const response = await answer(h, run, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'body' } } });
    }
    expect(await waitStatus(h, waitId)).toBe('open');
  });

  it('cancels a run of the starter with the reason user, and a late answer then gets 409', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    const response = await cancel(h, run);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: run, status: 'cancelled', cancelReason: 'user' });
    expect(await waitStatus(h, waitId)).toBe('cancelled');

    const late = await answer(h, run, { waitId, value: true });
    expect(late.statusCode).toBe(409);

    // A finished run does not change.
    const again = await cancel(h, run, { reason: 'twice' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'cancelled', cancelReason: 'user' });
  });

  it('cancels with the reason from the body, and answers 400 to a reason that is not valid', async () => {
    const h = await open();
    const run = await startRun(h);

    for (const body of [{ reason: '' }, { reason: 7 }, { reason: 'x'.repeat(1_001) }, { why: 'no' }]) {
      const response = await cancel(h, run, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
    }
    const response = await cancel(h, run, { reason: 'wrong month' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'cancelled', cancelReason: 'wrong month' });
  });

  it('answers 403 to a cancel from the answerer of the wait, and 404 to a different member', async () => {
    const h = await open();
    const { run } = await waitingRun(h);

    const answerer = await cancel(h, run, {}, { cookie: h.bob.cookie });
    expect(answerer.statusCode).toBe(403);
    expect(answerer.json()).toMatchObject({ error: { code: 'permission_denied' } });

    const other = await startRun(h);
    const member = await cancel(h, other, {}, { cookie: h.bob.cookie });
    expect(member.statusCode).toBe(404);
    expect(member.json()).toMatchObject({ error: { code: 'not_found', runId: other } });
    const read = await send(h, `/v1/runs/${other}`, { cookie: h.alice.cookie });
    expect(read.json()).toMatchObject({ status: 'queued' });
  });

  it('lets an administrator in a session cancel a run of a different account with the reason admin', async () => {
    const h = await open();
    const run = await startRun(h, h.bob.cookie);
    const response = await cancel(h, run);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'cancelled', cancelReason: 'admin' });
  });

  it('answers 403 origin to each new route for a request from a different origin with the session cookie', async () => {
    const h = await open();
    const { run, waitId } = await waitingRun(h);

    for (const origin of ['https://evil.example', null]) {
      const answered = await answer(h, run, { waitId, value: true }, { origin });
      expect(answered.statusCode).toBe(403);
      expect(answered.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'origin' } } });
      const cancelled = await cancel(h, run, {}, { origin });
      expect(cancelled.statusCode).toBe(403);
      expect(cancelled.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'origin' } } });
    }
    expect(await waitStatus(h, waitId)).toBe('open');
    const read = await send(h, `/v1/runs/${run}`, { cookie: h.alice.cookie });
    expect(read.json()).toMatchObject({ status: 'waiting' });
  });
});

describe('the account administration endpoints', () => {
  let next = 0;
  /** Invites a new person through the API as Alice, with a unique email. */
  async function invite(h: ServerHarness, body: Record<string, unknown> = {}) {
    next += 1;
    const email = `person-${next}-${Date.now()}@example.com`;
    const response = await send(h, '/v1/admin/accounts', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { email, displayName: `Person ${next}`, ...body },
    });
    expect(response.statusCode).toBe(201);
    return response.json<InvitedAccount>();
  }

  /** The account as `GET /v1/admin/accounts` gives it to Alice. */
  async function listed(h: ServerHarness, id: string): Promise<ListedAdminAccount | undefined> {
    const items: ListedAdminAccount[] = [];
    let cursor: string | undefined;
    do {
      const response = await send(h, `/v1/admin/accounts?limit=200${cursor !== undefined ? `&cursor=${cursor}` : ''}`, {
        cookie: h.alice.cookie,
      });
      expect(response.statusCode).toBe(200);
      const page = response.json<AdminAccountPage>();
      items.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return items.find((item) => item.id === id);
  }

  function expectDenied(response: { statusCode: number; json: () => unknown }, missing: string[]): void {
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing } } });
  }

  it('GET /v1/admin/accounts lists the accounts for an administrator and refuses a member', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/accounts?status=active&kind=person&role=reporter', { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    const ids = response.json<AdminAccountPage>().items.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining([h.alice.id, h.bob.id]));
    expect(await listed(h, h.alice.id)).toMatchObject({ systemRole: 'owner', appRoles: ['reporter'], unknownRoles: [] });

    expectDenied(await send(h, '/v1/admin/accounts', { cookie: h.bob.cookie }), ['zelkova:accounts']);
    const bad = await send(h, '/v1/admin/accounts?status=gone', { cookie: h.alice.cookie });
    expect(bad.statusCode).toBe(400);
  });

  it('GET /v1/admin/accounts shows a role that a deploy removed from the roles file as unknown', async () => {
    const h = await open();
    const { account } = await invite(h, { appRoles: ['analyst'] });
    await h.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'retired', $2)`, [account.id, h.alice.id]);

    const response = await send(h, '/v1/admin/accounts?role=retired', { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json<AdminAccountPage>().items).toEqual([
      expect.objectContaining({ id: account.id, appRoles: ['analyst', 'retired'], unknownRoles: ['retired'] }),
    ]);

    // An administrator can remove the unknown role.
    const removed = await send(h, `/v1/admin/accounts/${account.id}/roles/retired`, { method: 'DELETE', cookie: h.alice.cookie });
    expect(removed.statusCode).toBe(204);
    expect(await listed(h, account.id)).toMatchObject({ appRoles: ['analyst'], unknownRoles: [] });
  });

  it('GET /v1/admin/accounts gives the second factors of each person as counts and flags, and null for a service account', async () => {
    const h = await open();
    // The harness is shared, so the test adds the factors to new people, not to Alice or Bob.
    const { account: keys } = await invite(h);
    const { account: app } = await invite(h);
    const { account: invited } = await invite(h);
    for (const [account, totp] of [[keys, false], [app, true]] as const) {
      await h.pg.query('insert into auth_users (id, name, email, email_verified, two_factor_enabled) values ($1, $2, $3, true, $4)', [
        account.id,
        account.displayName,
        account.email,
        totp,
      ]);
    }
    for (const id of ['pk-one', 'pk-two']) {
      await h.pg.query(
        `insert into auth_passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up) values ($1, 'key', $2, $3, 0, 'singleDevice', false)`,
        [id, keys.id, `credential-${id}`],
      );
    }
    const created = await send(h, '/v1/admin/service-accounts', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { serviceName: 'factor-job', displayName: 'Factor job' },
    });
    expect(created.statusCode).toBe(201);
    const service = created.json<AdminAccount>();

    // The rule `identity.requireMfaForAdmins` is off in this harness, so no factor is required.
    expect((await listed(h, keys.id))?.factors).toEqual({ passkeys: 2, totp: false, required: false });
    expect((await listed(h, app.id))?.factors).toEqual({ passkeys: 0, totp: true, required: false });
    expect((await listed(h, invited.id))?.factors).toEqual({ passkeys: 0, totp: false, required: false });
    expect((await listed(h, service.id))?.factors).toBeNull();

    const body = (await send(h, '/v1/admin/accounts?limit=200', { cookie: h.alice.cookie })).body;
    expect(body).not.toContain('pk-one');
    expect(body).not.toContain('credential-pk-one');
  });

  it('POST /v1/admin/accounts invites a person, and only its response holds the URL', async () => {
    const h = await open();
    const { account, inviteUrl } = await invite(h, { appRoles: ['analyst'] });
    expect(account).toMatchObject({ kind: 'person', status: 'invited', systemRole: 'member', appRoles: ['analyst'], unknownRoles: [] });
    expect(inviteUrl).toMatch(new RegExp(`^${PUBLIC_URL}/invite/`));

    const list = await send(h, '/v1/admin/accounts?limit=200&status=invited', { cookie: h.alice.cookie });
    expect(list.body).not.toContain(inviteUrl);
    expect(list.body).not.toContain('inviteUrl');
    expect(h.lines.some((line) => JSON.stringify(line).includes(inviteUrl))).toBe(false);
  });

  it('POST /v1/admin/accounts refuses a member, a bad body and an email in use', async () => {
    const h = await open();
    const denied = await send(h, '/v1/admin/accounts', {
      method: 'POST',
      cookie: h.bob.cookie,
      body: { email: 'mallory@example.com', displayName: 'Mallory' },
    });
    expectDenied(denied, ['zelkova:accounts']);
    const bad = await send(h, '/v1/admin/accounts', { method: 'POST', cookie: h.alice.cookie, body: { email: 'x@example.com' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'body' } } });
    const used = await send(h, '/v1/admin/accounts', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { email: 'bob@example.com', displayName: 'Bob' },
    });
    expect(used.statusCode).toBe(409);
    expect(used.json()).toMatchObject({ error: { code: 'conflict', details: { reason: 'email_in_use' } } });
  });

  it('suspends and reactivates an account for an administrator and refuses a member', async () => {
    const h = await open();
    const { account } = await invite(h);
    const url = `/v1/admin/accounts/${account.id}`;

    expectDenied(await send(h, `${url}/suspend`, { method: 'POST', cookie: h.bob.cookie, body: { reason: 'Left.' } }), [
      'zelkova:accounts',
    ]);
    const noReason = await send(h, `${url}/suspend`, { method: 'POST', cookie: h.alice.cookie, body: {} });
    expect(noReason.statusCode).toBe(400);

    const suspended = await send(h, `${url}/suspend`, { method: 'POST', cookie: h.alice.cookie, body: { reason: 'Left the team.' } });
    expect(suspended.statusCode).toBe(204);
    expect(suspended.body).toBe('');
    expect(await listed(h, account.id)).toMatchObject({ status: 'suspended' });

    expectDenied(await send(h, `${url}/reactivate`, { method: 'POST', cookie: h.bob.cookie }), ['zelkova:accounts']);
    const reactivated = await send(h, `${url}/reactivate`, { method: 'POST', cookie: h.alice.cookie });
    expect(reactivated.statusCode).toBe(204);
    // The person never accepted the invitation, so the account is invited again.
    expect(await listed(h, account.id)).toMatchObject({ status: 'invited' });

    const missing = await send(h, `/v1/admin/accounts/${ids('acc')}/reactivate`, { method: 'POST', cookie: h.alice.cookie });
    expect(missing.statusCode).toBe(404);
  });

  it('POST /v1/admin/accounts/{id}/invitation issues a new URL for an administrator and refuses a member', async () => {
    const h = await open();
    const { account, inviteUrl } = await invite(h);
    const url = `/v1/admin/accounts/${account.id}/invitation`;

    expectDenied(await send(h, url, { method: 'POST', cookie: h.bob.cookie }), ['zelkova:accounts']);
    const response = await send(h, url, { method: 'POST', cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    const body = response.json<ReissuedInvitation>();
    expect(Object.keys(body)).toEqual(['inviteUrl']);
    expect(body.inviteUrl).toMatch(new RegExp(`^${PUBLIC_URL}/invite/`));
    expect(body.inviteUrl).not.toBe(inviteUrl);
  });

  it('assigns and removes a role for an administrator and refuses a member', async () => {
    const h = await open();
    const { account } = await invite(h);
    const url = `/v1/admin/accounts/${account.id}/roles/analyst`;

    expectDenied(await send(h, url, { method: 'PUT', cookie: h.bob.cookie }), ['zelkova:roles']);
    const assigned = await send(h, url, { method: 'PUT', cookie: h.alice.cookie });
    expect(assigned.statusCode).toBe(204);
    expect(await listed(h, account.id)).toMatchObject({ appRoles: ['analyst'] });

    const unknown = await send(h, `/v1/admin/accounts/${account.id}/roles/retired`, { method: 'PUT', cookie: h.alice.cookie });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'role' } } });

    expectDenied(await send(h, url, { method: 'DELETE', cookie: h.bob.cookie }), ['zelkova:roles']);
    const removed = await send(h, url, { method: 'DELETE', cookie: h.alice.cookie });
    expect(removed.statusCode).toBe(204);
    expect(await listed(h, account.id)).toMatchObject({ appRoles: [] });
  });

  /** Invites a person through the API and accepts the invitation. Returns the account ID and the session cookie. */
  async function signedIn(h: ServerHarness, body: Record<string, unknown> = {}): Promise<{ id: string; cookie: string }> {
    const { account, inviteUrl } = await invite(h, body);
    const accepted = await send(h, `/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`, {
      method: 'POST',
      body: { password: PASSWORD },
    });
    expect(accepted.statusCode).toBe(200);
    return { id: account.id, cookie: cookiesOf(accepted.headers['set-cookie']) };
  }

  it('an owner makes a member an administrator: 204, the session of the member ends, and one entry holds the change', async () => {
    const h = await open();
    const member = await signedIn(h);
    expect((await send(h, '/v1/me', { cookie: member.cookie })).statusCode).toBe(200);
    const response = await send(h, `/v1/admin/accounts/${member.id}/system-role`, {
      method: 'PUT',
      cookie: h.alice.cookie,
      body: { role: 'admin' },
    });
    expect(response.statusCode).toBe(204);
    expect((await send(h, '/v1/me', { cookie: member.cookie })).statusCode).toBe(401);
    expect(await listed(h, member.id)).toMatchObject({ systemRole: 'admin' });
    const { rows } = await h.pg.query<{ meta: Record<string, unknown> }>(
      "select meta from logs where kind = 'admin' and meta->>'action' = 'account.set-system-role' and meta->>'target' = $1",
      [member.id],
    );
    expect(rows.map((row) => row.meta)).toEqual([{ action: 'account.set-system-role', target: member.id, before: 'member', after: 'admin' }]);
  });

  it('PUT /v1/admin/accounts/{id}/system-role refuses a member, an administrator, a bad body, an unknown account and the last active owner', async () => {
    const h = await open();
    const { account } = await invite(h);
    const url = `/v1/admin/accounts/${account.id}/system-role`;
    expectDenied(await send(h, url, { method: 'PUT', cookie: h.bob.cookie, body: { role: 'admin' } }), ['zelkova:admins']);
    // An administrator holds zelkova:accounts but not zelkova:admins.
    const admin = await signedIn(h, { systemRole: 'admin' });
    expectDenied(await send(h, url, { method: 'PUT', cookie: admin.cookie, body: { role: 'admin' } }), ['zelkova:admins']);
    expect(await listed(h, account.id)).toMatchObject({ systemRole: 'member' });

    const bad = await send(h, url, { method: 'PUT', cookie: h.alice.cookie, body: { role: 'boss' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'body' } } });
    const missing = await send(h, `/v1/admin/accounts/${ids('acc')}/system-role`, { method: 'PUT', cookie: h.alice.cookie, body: { role: 'admin' } });
    expect(missing.statusCode).toBe(404);
    // Alice is the only active owner of the shared harness.
    const last = await send(h, `/v1/admin/accounts/${h.alice.id}/system-role`, { method: 'PUT', cookie: h.alice.cookie, body: { role: 'member' } });
    expect(last.statusCode).toBe(409);
    expect(last.json()).toMatchObject({ error: { code: 'conflict', details: { reason: 'last_owner' } } });
    expect(await listed(h, h.alice.id)).toMatchObject({ systemRole: 'owner' });
  });

  it('GET /v1/admin/roles lists each role of the roles file with its accounts for an administrator and refuses a member', async () => {
    const h = await open();
    const { account } = await invite(h, { appRoles: ['payroll'] });

    const response = await send(h, '/v1/admin/roles', { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    const items = response.json<RoleList>().items;
    expect(items.map((item) => item.name)).toEqual(['analyst', 'payroll', 'reporter']);
    const reporter = items.find((item) => item.name === 'reporter');
    expect(reporter).toMatchObject({ description: null, permissions: ['reports:run'] });
    expect(reporter?.accounts.map((holder) => holder.id)).toEqual(expect.arrayContaining([h.alice.id, h.bob.id]));
    expect(items.find((item) => item.name === 'payroll')?.accounts).toContainEqual({
      id: account.id,
      kind: 'person',
      displayName: account.displayName,
      email: account.email,
      status: 'invited',
    });

    expectDenied(await send(h, '/v1/admin/roles', { cookie: h.bob.cookie }), ['zelkova:roles']);
  });

  it('refuses each route to a caller without a session with details.reason session_required', async () => {
    const h = await open();
    const grant: Caller = {
      accountId: h.alice.id,
      accountKind: 'person',
      via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' },
    };
    const server = h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    const id = h.bob.id;
    const routes: [NonNullable<Parameters<typeof send>[2]>['method'], string, unknown?][] = [
      ['GET', '/v1/admin/accounts'],
      ['POST', '/v1/admin/accounts', { email: 'eve@example.com', displayName: 'Eve' }],
      ['POST', `/v1/admin/accounts/${id}/suspend`, { reason: 'No.' }],
      ['POST', `/v1/admin/accounts/${id}/reactivate`],
      ['POST', `/v1/admin/accounts/${id}/invitation`],
      ['PUT', `/v1/admin/accounts/${id}/roles/analyst`],
      ['DELETE', `/v1/admin/accounts/${id}/roles/reporter`],
      ['PUT', `/v1/admin/accounts/${id}/system-role`, { role: 'admin' }],
      ['GET', '/v1/admin/roles'],
    ];
    for (const [method, url, body] of routes) {
      const response = await send(h, url, { server, method, ...(body !== undefined ? { body } : {}) });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
    }
    expect(await listed(h, h.bob.id)).toMatchObject({ status: 'active', appRoles: ['reporter'] });
  });
});

/** A model adapter that the model routes list. It answers no call. */
@ModelAdapterKind({ kind: 'still' })
class StillModel {
  declare static configure: ConfigurableModel<ModelConfig>['configure'];
  readonly capabilities = { tools: false, structuredOutput: true, contextTokens: 1_000 };
  constructor(readonly config: ModelConfig) {}
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async complete(): Promise<ModelResponse> {
    throw new Error('The test calls no model.');
  }
}

describe('the model administration endpoints', () => {
  let provider: RunningLlm | undefined;
  afterAll(async () => {
    await provider?.close();
  });

  /** A server with an LLM provider of one model, `default`, that nobody allowed yet. */
  const withModels = async (h: ServerHarness): Promise<RunningServer> => {
    provider ??= await createLlm({
      models: { default: StillModel.configure({ price: { inputPerMTok: 1, outputPerMTok: 2 } }) },
      secrets: h.store.secrets,
      store: h.store,
      access: h.access,
      logger: h.logger,
      out: () => {},
    });
    return h.serverWith({ llm: provider });
  };

  it('lists the models, and an owner allows and disallows a model through the API', async () => {
    const h = await open();
    const server = await withModels(h);
    const cookie = h.alice.cookie;

    const before = await send(h, '/v1/admin/models', { server, cookie });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({
      items: [
        {
          name: 'default',
          kind: 'still',
          allowed: false,
          available: true,
          lastErrorCode: null,
          lastErrorAt: null,
          capabilities: { tools: false, structuredOutput: true, contextTokens: 1_000, images: false },
          price: { inputPerMTok: 1, outputPerMTok: 2 },
        },
      ],
    });

    const allow = await send(h, '/v1/admin/models/default', { server, cookie, method: 'PUT', body: { allowed: true } });
    expect(allow.statusCode).toBe(204);
    expect((await send(h, '/v1/admin/models', { server, cookie })).json()).toMatchObject({ items: [{ name: 'default', allowed: true }] });

    const disallow = await send(h, '/v1/admin/models/default', { server, cookie, method: 'PUT', body: { allowed: false } });
    expect(disallow.statusCode).toBe(204);
    expect((await send(h, '/v1/admin/models', { server, cookie })).json()).toMatchObject({ items: [{ name: 'default', allowed: false }] });
  });

  it('refuses a member without zelkova:models', async () => {
    const h = await open();
    const server = await withModels(h);
    for (const response of [
      await send(h, '/v1/admin/models', { server, cookie: h.bob.cookie }),
      await send(h, '/v1/admin/models/default', { server, cookie: h.bob.cookie, method: 'PUT', body: { allowed: true } }),
    ]) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:models'] } } });
    }
  });

  it('gives 403 with session_required to an OAuth token on PUT /v1/admin/models/{name}', async () => {
    const h = await open();
    await withModels(h);
    const grant: Caller = {
      accountId: h.alice.id,
      accountKind: 'person',
      via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' },
    };
    const server = h.serverWith({ llm: provider!, identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    const response = await send(h, '/v1/admin/models/default', { server, method: 'PUT', body: { allowed: true } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
  });

  it('answers 404 for a model that is not registered, and 400 for a body without allowed', async () => {
    const h = await open();
    const server = await withModels(h);
    const cookie = h.alice.cookie;
    const unknown = await send(h, '/v1/admin/models/unknown', { server, cookie, method: 'PUT', body: { allowed: true } });
    expect(unknown.statusCode).toBe(404);
    const invalid = await send(h, '/v1/admin/models/default', { server, cookie, method: 'PUT', body: { allowed: 'yes' } });
    expect(invalid.statusCode).toBe(400);
  });

  it('lists no model for an application without models', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/models', { cookie: h.alice.cookie });
    expect(response.json()).toEqual({ items: [] });
    const put = await send(h, '/v1/admin/models/default', { cookie: h.alice.cookie, method: 'PUT', body: { allowed: true } });
    expect(put.statusCode).toBe(404);
  });
});

describe('the budget and usage endpoints', () => {
  let provider: RunningLlm | undefined;
  afterAll(async () => {
    await provider?.close();
  });

  /** A server with an LLM provider of one model. The budget and usage tables start empty. */
  const withBudgets = async (h: ServerHarness): Promise<RunningServer> => {
    provider ??= await createLlm({
      models: { default: StillModel.configure({ price: { inputPerMTok: 1, outputPerMTok: 2 } }) },
      secrets: h.store.secrets,
      store: h.store,
      access: h.access,
      workflows: new Set(['monthly-sales-report']),
      logger: h.logger,
      out: () => {},
    });
    await h.pg.query('delete from model_budgets');
    await h.pg.query('delete from model_calls');
    return h.serverWith({ llm: provider });
  };

  /** The `budget.*` admin entries of the account, in order. */
  const budgetEntries = async (h: ServerHarness, accountId: string) => {
    await h.logger.flush();
    const { rows } = await h.pg.query<{ meta: Record<string, unknown> }>(
      "select meta from logs where kind = 'admin' and account_id = $1 and meta->>'action' like 'budget.%' order by id",
      [accountId],
    );
    return rows.map((row) => row.meta);
  };

  it('an administrator puts a budget at /v1/admin/budgets/account/%2A, then lists, reads and removes it', async () => {
    const h = await open();
    const server = await withBudgets(h);
    const cookie = h.alice.cookie;
    const before = (await budgetEntries(h, h.alice.id)).length;

    const put = await send(h, '/v1/admin/budgets/account/%2A', { server, cookie, method: 'PUT', body: { limitUsd: 10 } });
    expect(put.statusCode).toBe(204);
    const budget = { scope: 'account', target: '*', limitUsd: 10, updatedBy: h.alice.id, updatedAt: expect.any(String) };
    expect((await send(h, '/v1/admin/budgets', { server, cookie })).json()).toEqual({ items: [budget] });
    expect((await budgetEntries(h, h.alice.id)).slice(before)).toEqual([{ action: 'budget.set', scope: 'account', target: '*', after: 10 }]);

    const one = await send(h, '/v1/admin/budgets/account/*', { server, cookie });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual(budget);

    expect((await send(h, '/v1/admin/budgets/account/%2A', { server, cookie, method: 'DELETE' })).statusCode).toBe(204);
    expect((await send(h, '/v1/admin/budgets/account/%2A', { server, cookie })).statusCode).toBe(404);
    // A removal of a budget that does not exist answers 204 and writes no entry.
    expect((await send(h, '/v1/admin/budgets/account/%2A', { server, cookie, method: 'DELETE' })).statusCode).toBe(204);
    expect((await budgetEntries(h, h.alice.id)).slice(before).map((meta) => meta['action'])).toEqual(['budget.set', 'budget.remove']);
  });

  it('answers 400 for an unknown scope or a limit outside the rules, and 404 for an unknown workflow or account', async () => {
    const h = await open();
    const server = await withBudgets(h);
    const cookie = h.alice.cookie;
    const put = (path: string, body: unknown) => send(h, `/v1/admin/budgets/${path}`, { server, cookie, method: 'PUT', body });

    expect((await send(h, '/v1/admin/budgets/team/%2A', { server, cookie })).statusCode).toBe(400);
    for (const body of [{ limitUsd: -1 }, { limitUsd: 1.234 }, { limitUsd: 10_000_000_000 }, { limitUsd: '10' }, {}, { limitUsd: 1, extra: true }]) {
      expect((await put('account/%2A', body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await put('workflow/payroll-v2', { limitUsd: 1 })).statusCode).toBe(404);
    expect((await put('account/acc_unknown', { limitUsd: 1 })).statusCode).toBe(404);
    expect((await put('run/monthly-sales-report', { limitUsd: 0 })).statusCode).toBe(204);
    expect((await put(`account/${h.bob.id}`, { limitUsd: 9_999_999_999.99 })).statusCode).toBe(204);
  });

  it('the usage of a month has one row for a model with two successful calls and one failed call', async () => {
    const h = await open();
    const server = await withBudgets(h);
    const cookie = h.alice.cookie;
    const month = new Date().toISOString().slice(0, 7);
    const call = async (cost: number, errorCode: string | null) =>
      h.pg.query(
        `insert into model_calls (id, account_id, purpose, model, input_tokens, output_tokens, cost_usd, duration_ms, error_code, created_at, purge_after)
         values ($1, $2, 'chat', 'default', $3, $3, $4, 1, $5, now(), now() + interval '13 months')`,
        [ids('mcall'), h.alice.id, errorCode === null ? 100 : 0, cost, errorCode],
      );
    await call(0.25, null);
    await call(0.5, null);
    await call(0, 'rate_limited');

    const response = await send(h, `/v1/admin/usage?month=${month}&groupBy=model`, { server, cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      month,
      groupBy: 'model',
      items: [{ key: 'default', costUsd: 0.75, inputTokens: 200, outputTokens: 200, cachedInputTokens: 0, calls: 3, failedCalls: 1 }],
    });
    // The default month is the current month, and the default group is account.
    expect((await send(h, '/v1/admin/usage', { server, cookie })).json()).toMatchObject({ month, groupBy: 'account', items: [{ key: h.alice.id, calls: 3 }] });
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
    for (const query of [`month=${next}`, 'month=2026-13', 'groupBy=run']) {
      expect((await send(h, `/v1/admin/usage?${query}`, { server, cookie })).statusCode, query).toBe(400);
    }
  });

  it('refuses a member without zelkova:models, and answers an empty list without models', async () => {
    const h = await open();
    const server = await withBudgets(h);
    for (const [method, url, body] of [
      ['GET', '/v1/admin/budgets', undefined],
      ['GET', '/v1/admin/budgets/account/%2A', undefined],
      ['PUT', '/v1/admin/budgets/account/%2A', { limitUsd: 1 }],
      ['DELETE', '/v1/admin/budgets/account/%2A', undefined],
      ['GET', '/v1/admin/usage', undefined],
    ] as const) {
      const response = await send(h, url, { server, cookie: h.bob.cookie, method, ...(body !== undefined ? { body } : {}) });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:models'] } } });
    }
    expect((await send(h, '/v1/admin/budgets', { cookie: h.alice.cookie })).json()).toEqual({ items: [] });
    expect((await send(h, '/v1/admin/usage', { cookie: h.alice.cookie })).json()).toMatchObject({ items: [] });
    expect((await send(h, '/v1/admin/budgets/account/%2A', { cookie: h.alice.cookie, method: 'PUT', body: { limitUsd: 1 } })).statusCode).toBe(404);
  });
});

describe('the /auth mount', () => {
  it('serves the OAuth metadata of identity under /.well-known, and answers not_found for another path there', async () => {
    const h = await open();
    const server = await send(h, '/.well-known/oauth-authorization-server/auth', { origin: null });
    expect(server.statusCode).toBe(200);
    expect(server.json()).toMatchObject({ issuer: `${PUBLIC_URL}/auth`, client_id_metadata_document_supported: true });
    const resource = await send(h, '/.well-known/oauth-protected-resource/mcp', { origin: null });
    expect(resource.statusCode).toBe(200);
    expect(resource.json()).toMatchObject({ resource: `${PUBLIC_URL}/mcp`, authorization_servers: [`${PUBLIC_URL}/auth`] });
    const jwks = await send(h, '/auth/jwks', { origin: null });
    expect(jwks.statusCode).toBe(200);
    // The console does not serve index.html under /.well-known.
    const unknown = await send(h, '/.well-known/security.txt', { origin: null });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.body).not.toBe(INDEX_HTML);
  });

  it('signs in with a password through identity and returns a session cookie that /v1 accepts', async () => {
    const h = await open();
    const response = await send(h, '/auth/sign-in/email', {
      method: 'POST',
      body: { email: 'alice@example.com', password: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    const cookie = cookiesOf(response.headers['set-cookie']);
    expect(cookie).not.toBe('');
    const me = await send(h, '/v1/me', { cookie });
    expect(me.json()).toMatchObject({ account: { id: h.alice.id } });
  });

  it('sends a new session cookie on a /v1 response when identity extends the session', async () => {
    const h = await open();
    // A second identity on the same store, with a Clock that the test moves.
    let now = Date.now();
    const clock: Clock = {
      now: () => new Date(now),
      setTimeout: (callback, ms) => systemClock.setTimeout(callback, ms),
      sleep: (ms, signal) => systemClock.sleep(ms, signal),
    };
    const identity = await createIdentity({ store: h.store, logger: h.logger, settings: { publicUrl: PUBLIC_URL }, clock });
    const server = h.serverWith({ identity });
    const signIn = await send(h, '/auth/sign-in/email', {
      method: 'POST',
      body: { email: 'bob@example.com', password: PASSWORD },
      server,
    });
    expect(signIn.statusCode).toBe(200);
    const cookie = cookiesOf(signIn.headers['set-cookie']);
    const DAY_MS = 24 * 60 * 60 * 1_000;

    // Within 1 day the session does not change, so the response has no cookie.
    now += DAY_MS / 2;
    const unchanged = await send(h, '/v1/me', { cookie, server });
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.headers['set-cookie']).toBeUndefined();

    now += DAY_MS / 2 + 60_000;
    const extended = await send(h, '/v1/me', { cookie, server });
    expect(extended.statusCode).toBe(200);
    const setCookie = [extended.headers['set-cookie'] ?? []].flat().map(String);
    expect(setCookie).toHaveLength(1);
    expect(setCookie[0]).toMatch(/^__Secure-better-auth\.session_token=/);
    expect(setCookie[0]).toMatch(/; Max-Age=604800;/);
    const { rows } = await h.pg.query<{ expires_at: Date }>(
      'select expires_at from auth_sessions where token = $1',
      [decodeURIComponent(cookie.split('=')[1] ?? '').split('.')[0]],
    );
    expect(rows[0]?.expires_at.getTime()).toBe(now + 7 * DAY_MS);

    // The session row has the new expiry also when a later step refuses the request.
    now += DAY_MS + 60_000;
    const refused = await send(h, '/v1/workflows/weekly-digest/runs', {
      method: 'POST',
      cookie,
      origin: 'https://other.example.com',
      body: { input: {} },
      server,
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.headers['set-cookie']).toBeDefined();
  });

  it('passes the error of identity through', async () => {
    const h = await open();
    const response = await send(h, '/auth/sign-in/email', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'wrong password here' },
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.headers['set-cookie']).toBeUndefined();
  });
});

describe('health checks', () => {
  it('answers /healthz and /readyz with 200 while the store is healthy', async () => {
    const h = await open();
    expect((await send(h, '/healthz')).statusCode).toBe(200);
    const ready = await send(h, '/readyz');
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready', checks: { store: 'ok', migrations: 'ok' } });
  });

  it('answers /readyz with 503 while a migration is pending', async () => {
    const h = await open();
    const later = { module: 'later', migrations: [{ id: '209901010000_later_table', sql: ['create table later_table (id text primary key)'] }] };
    const server = h.serverWith({ contributions: [...h.contributions, later] });
    const ready = await send(h, '/readyz', { server });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ checks: { migrations: 'pending' } });
  });

  it('answers /readyz with 503 while the database of an adapter lacks a migration (#800)', async () => {
    const h = await open();
    const server = h.serverWith({ pendingAdapterMigrations: () => ['crm-db'] });
    const ready = await send(h, '/readyz', { server });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ checks: { migrations: 'pending' } });
  });

  it('answers /readyz with 503 when the store is not healthy', async () => {
    const h = await open();
    const server = h.serverWith({ store: { ...h.store, health: async () => ({ ok: false, checks: { database: 'unreachable' } }) } });
    expect((await send(h, '/readyz', { server })).statusCode).toBe(503);
  });
});

describe('the console files', () => {
  it('serves a file, and index.html for an unknown path, with the security headers', async () => {
    const h = await open();
    const file = await send(h, '/app.js');
    expect(file.statusCode).toBe(200);
    expect(file.body).toContain('zelkova');

    for (const path of ['/', '/runs/run_123', '/admin/secrets']) {
      const page = await send(h, path);
      expect(page.statusCode).toBe(200);
      expect(page.body).toBe(INDEX_HTML);
      expect(page.headers['content-type']).toMatch(/^text\/html/);
      expect(page.headers['content-security-policy']).toBe(
        "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      expect(page.headers['x-content-type-options']).toBe('nosniff');
      expect(page.headers['referrer-policy']).toBe('same-origin');
    }
  });

  it('adds the sources of console.csp to the policy, and keeps frame-ancestors and base-uri', async () => {
    const h = await open();
    const server = h.serverWith({
      console: {
        csp: {
          scriptSrc: ['https://cdn.example.com'],
          fontSrc: ['https://fonts.gstatic.com', 'data:'],
          connectSrc: ['wss://events.example.com'],
        },
      },
    });
    for (const path of ['/', '/app.js', '/v1/me', '/healthz']) {
      const response = await send(h, path, { server });
      expect(response.headers['content-security-policy']).toBe(
        "default-src 'self'; script-src 'self' https://cdn.example.com; font-src 'self' https://fonts.gstatic.com data:; " +
          "connect-src 'self' wss://events.example.com; frame-ancestors 'none'; base-uri 'none'",
      );
    }
  });

  it('writes console.title into the page title of the built-in console, and not of a custom console', async () => {
    const h = await open();
    const server = h.serverWith({ builtInConsole: true, console: { title: 'km-console <&>' } });
    for (const path of ['/', '/index.html', '/runs/run_123']) {
      const page = await send(h, path, { server });
      expect(page.statusCode).toBe(200);
      expect(page.body).toBe('<!doctype html><title>km-console &#60;&#38;&#62;</title>');
      expect(page.headers['content-type']).toMatch(/^text\/html/);
    }

    // Without console.title, the built-in console gets the default title.
    expect((await send(h, '/', { server: h.serverWith({ builtInConsole: true }) })).body).toBe(INDEX_HTML);
    // A built-in console without index.html answers not_found, as sendFile does.
    const missing = h.serverWith({ builtInConsole: true, consoleRoot: tmpdir() + '/zelkova-no-console-dir' });
    expect((await send(h, '/', { server: missing })).statusCode).toBe(404);

    const custom = h.serverWith({ console: { title: 'km-console' } });
    for (const path of ['/', '/runs/run_123']) {
      expect((await send(h, path, { server: custom })).body).toBe(INDEX_HTML);
    }
  });

  it('answers not_found for an unknown path when the server has no console', async () => {
    const h = await open();
    const server = h.serverWith({ consoleRoot: undefined });
    const response = await send(h, '/runs/run_123', { server });
    expect(response.statusCode).toBe(404);
  });
});

describe('resolveServerSettings', () => {
  it('applies the defaults', () => {
    const settings = resolveServerSettings({ publicUrl: 'https://zelkova.example.com/' });
    expect(settings).toMatchObject({
      publicUrl: 'https://zelkova.example.com',
      port: 8080,
      maxBodyBytes: 2 * 1024 * 1024,
      requestTimeoutMs: 60_000,
      shutdownGraceMs: 30_000,
      trustProxy: false,
    });
    expect([...settings.origins]).toEqual(['https://zelkova.example.com']);
  });

  it('refuses an http public URL except for localhost', () => {
    expect(() => resolveServerSettings({ publicUrl: 'http://zelkova.example.com' })).toThrow(/https/);
    expect(resolveServerSettings({ publicUrl: 'http://localhost:8080' }).publicUrl).toBe('http://localhost:8080');
  });

  it('refuses a duration or a number that is not valid', () => {
    expect(() => resolveServerSettings({ publicUrl: PUBLIC_URL, shutdownGrace: '5 minutes' as never })).toThrow();
    expect(() => resolveServerSettings({ publicUrl: PUBLIC_URL, maxBodyBytes: 0 })).toThrow();
    expect(() => resolveServerSettings({ publicUrl: PUBLIC_URL, allowedOrigins: ['not a url'] })).toThrow();
  });

  it('allows a cookie write from an allowed origin', async () => {
    const h = await open();
    const server = h.serverWith({ settings: { publicUrl: PUBLIC_URL, allowedOrigins: ['https://app.example.com'] } });
    const response = await send(h, '/v1/workflows/weekly-digest/runs', {
      method: 'POST',
      cookie: h.alice.cookie,
      origin: 'https://app.example.com',
      body: { input: {} },
      server,
    });
    expect(response.statusCode).toBe(202);
  });
});

describe('resolveConsoleSettings', () => {
  const DEFAULT_CSP = "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'";

  it('has no link and the default policy by default', () => {
    expect(resolveConsoleSettings()).toEqual({ title: 'Zelkova', links: [], contentSecurityPolicy: DEFAULT_CSP });
    expect(resolveConsoleSettings({})).toEqual({ title: 'Zelkova', links: [], contentSecurityPolicy: DEFAULT_CSP });
    expect(resolveConsoleSettings(CONSOLE_SETTING_DEFAULTS).contentSecurityPolicy).toBe(DEFAULT_CSP);
    expect(resolveConsoleSettings({ csp: {} }).contentSecurityPolicy).toBe(DEFAULT_CSP);
  });

  it('keeps console.title, and refuses an empty title', () => {
    expect(resolveConsoleSettings({ title: 'km-console' }).title).toBe('km-console');
    expect(() => resolveConsoleSettings({ title: ' ' })).toThrow(/console.title/);
  });

  it('adds each valid source to its directive, in a fixed order', () => {
    const csp = {
      connectSrc: ['https://api.example.com', 'wss://events.example.com:8443'],
      fontSrc: ['https://fonts.gstatic.com', 'data:'],
      mediaSrc: ['https://storage.googleapis.com', 'data:'],
      imgSrc: ['https://*.images.example.com/avatars/', 'data:'],
      styleSrc: ['https://fonts.googleapis.com', "'sha256-AbC+/12_-xyz='"],
      scriptSrc: ["'sha384-q1w2e3=='"],
    };
    expect(resolveConsoleSettings({ csp }).contentSecurityPolicy).toBe(
      "default-src 'self'; script-src 'self' 'sha384-q1w2e3=='; " +
        "style-src 'self' https://fonts.googleapis.com 'sha256-AbC+/12_-xyz='; " +
        "img-src 'self' https://*.images.example.com/avatars/ data:; font-src 'self' https://fonts.gstatic.com data:; " +
        "media-src 'self' https://storage.googleapis.com data:; " +
        "connect-src 'self' https://api.example.com wss://events.example.com:8443; frame-ancestors 'none'; base-uri 'none'",
    );
  });

  it.each([
    ['scriptSrc', "'unsafe-inline'"],
    ['scriptSrc', "'unsafe-eval'"],
    ['scriptSrc', "'strict-dynamic'"],
    ['scriptSrc', "'nonce-abc'"],
    ['scriptSrc', '*'],
    ['scriptSrc', 'https://*'],
    ['scriptSrc', 'https://*.com'],
    ['scriptSrc', 'https:'],
    ['scriptSrc', 'http://cdn.example.com'],
    ['scriptSrc', 'cdn.example.com'],
    ['scriptSrc', 'data:'],
    ['scriptSrc', 'https://cdn.example.com; frame-ancestors *'],
    ['scriptSrc', 'https://a.example.com,https://b.example.com'],
    ['scriptSrc', 'https://a.example.com https://b.example.com'],
    ['scriptSrc', "https://cdn.example.com/'self'"],
    ['styleSrc', "'unsafe-inline'"],
    ['imgSrc', 'blob:'],
    ['imgSrc', "'sha256-abc='"],
    ['fontSrc', 'wss://fonts.example.com'],
    ['mediaSrc', 'blob:'],
    ['mediaSrc', 'http://media.example.com'],
    ['mediaSrc', 'wss://media.example.com'],
    ['connectSrc', 'ws://events.example.com'],
    ['connectSrc', ''],
  ])('refuses the source %s %j', (key, source) => {
    expect(() => resolveConsoleSettings({ csp: { [key]: ['https://ok.example.com', source] } })).toThrow(
      new RegExp(`^The setting console\\.csp\\.${key}\\.1 must be `),
    );
  });

  it('has no setting for default-src, frame-ancestors or base-uri', () => {
    for (const key of ['defaultSrc', 'frameAncestors', 'baseUri']) {
      expect(() => resolveConsoleSettings({ csp: { [key]: ['https://evil.example.com'] } as never })).toThrow(
        `The setting console.csp.${key} is not known.`,
      );
    }
  });

  it('accepts a path on the same origin and an https URL', () => {
    const links = [
      { label: 'Services', href: '/services/' },
      { label: 'Report', href: '/reports?month=2026-10#top' },
      { label: 'Handbook', href: 'https://handbook.example.com/zelkova' },
    ];
    expect(resolveConsoleSettings({ links }).links).toEqual(links);
  });

  it.each([
    'services/',
    '//evil.example.com/',
    '/\\evil.example.com/',
    'http://handbook.example.com/',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https:',
    '/a b',
    '/a\tb',
    '',
  ])('refuses the href %j', (href) => {
    expect(() => resolveConsoleSettings({ links: [{ label: 'Bad', href }] })).toThrow(
      'The setting console.links.0.href must be a path that starts with one "/", or an https URL.',
    );
  });

  it('refuses a link without a label', () => {
    expect(() => resolveConsoleSettings({ links: [{ label: ' ', href: '/services/' }] })).toThrow(
      'The setting console.links.0.label must be a text that is not empty.',
    );
  });
});

describe('OAuth access tokens on /v1', () => {
  /** An access token through the full flow. The consent ticks `permissions`. */
  async function tokenOf(h: ServerHarness, email: string, resource: string, permissions: string[]): Promise<string> {
    const { tokens } = await flow(h, resource, { email, permissions, prompt: 'consent' });
    return tokens.access_token;
  }

  /** A request of a program: the token, no cookie and no Origin header. */
  function bearer(h: ServerHarness, url: string, token: string, options: Omit<Send, 'cookie' | 'origin'> = {}) {
    return send(h, url, { ...options, origin: null, headers: { ...options.headers, authorization: `Bearer ${token}` } });
  }

  async function withAnalyst<T>(h: ServerHarness, accountId: string, fn: () => Promise<T>): Promise<T> {
    await h.pg.query(`insert into role_assignments (account_id, role) values ($1, 'analyst') on conflict do nothing`, [accountId]);
    try {
      return await fn();
    } finally {
      await h.pg.query(`delete from role_assignments where account_id = $1 and role = 'analyst'`, [accountId]);
    }
  }

  it('authenticates a token for the resource api, starts a run without Origin, and records the grant on the run', async () => {
    const h = await open();
    const token = await tokenOf(h, 'bob@example.com', API, ['reports:run']);
    const me = await bearer(h, '/v1/me', token);
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ via: 'grant', account: { id: h.bob.id } });

    const started = await bearer(h, '/v1/workflows/monthly-sales-report/runs', token, {
      method: 'POST',
      body: { input: { month: '2026-11' } },
    });
    expect(started.statusCode).toBe(202);
    const { rows } = await h.pg.query<{ caller: { via: Record<string, unknown> } }>('select caller from runs where id = $1', [
      started.json<{ id: string }>().id,
    ]);
    const { rows: grants } = await h.pg.query<{ id: string }>(
      'select id from client_grants where account_id = $1 and revoked_at is null',
      [h.bob.id],
    );
    expect(rows[0]?.caller.via).toEqual({ kind: 'grant', grantId: grants[0]?.id, clientName: 'Test MCP client' });
  });

  it('answers 401 with WWW-Authenticate: Bearer for a token of the resource mcp', async () => {
    const h = await open();
    const token = await tokenOf(h, 'bob@example.com', MCP, ['reports:run']);
    const response = await bearer(h, '/v1/me', token);
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
  });

  it('does not fall back to the session cookie after a bad token', async () => {
    const h = await open();
    const response = await send(h, '/v1/me', { cookie: h.alice.cookie, headers: { authorization: 'Bearer not.a.token' } });
    expect(response.statusCode).toBe(401);
  });

  it('an owner token on an administration endpoint is 403 session_required', async () => {
    const h = await open();
    expect((await send(h, '/v1/admin/accounts', { cookie: h.alice.cookie })).statusCode).toBe(200);
    const token = await tokenOf(h, 'alice@example.com', API, ['reports:run']);
    const response = await bearer(h, '/v1/admin/accounts', token);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
  });

  it('a grant scoped to crm:read cannot start a workflow that needs reports:run', async () => {
    const h = await open();
    await withAnalyst(h, h.bob.id, async () => {
      const token = await tokenOf(h, 'bob@example.com', API, ['crm:read']);
      const response = await bearer(h, '/v1/workflows/monthly-sales-report/runs', token, {
        method: 'POST',
        body: { input: { month: '2026-11' } },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['reports:run'] } } });
    });
  });

  it('a grant with the scope all gets a new role at the next request', async () => {
    const h = await open();
    const token = await tokenOf(h, 'bob@example.com', API, ['reports:run']);
    const before = await bearer(h, '/v1/me', token);
    expect(before.json<{ access: { permissions: string[] } }>().access.permissions).toEqual(['reports:run']);
    await withAnalyst(h, h.bob.id, async () => {
      const after = await bearer(h, '/v1/me', token);
      expect(after.json<{ access: { permissions: string[] } }>().access.permissions.sort()).toEqual(['crm:read', 'reports:run']);
    });
  });

  it('a grant scope of crm:read and model:default gives exactly crm:read', async () => {
    const h = await open();
    await withAnalyst(h, h.bob.id, async () => {
      const token = await tokenOf(h, 'bob@example.com', API, ['crm:read']);
      await h.pg.query(`update client_grants set scope = $1 where account_id = $2 and revoked_at is null`, [
        ['crm:read', 'model:default'],
        h.bob.id,
      ]);
      const me = await bearer(h, '/v1/me', token);
      expect(me.json()).toMatchObject({ access: { permissions: ['crm:read'], narrowedByGrant: true } });
    });
  });
});

describe('chat service adapters on /v1', () => {
  /** A request of an adapter: its credential and the platform user, no cookie and no Origin header. */
  function adapter(h: ServerHarness, url: string, credential: string, user: string | null, options: Omit<Send, 'cookie' | 'origin'> = {}) {
    return send(h, url, {
      ...options,
      origin: null,
      headers: { ...options.headers, authorization: `Bearer ${credential}`, ...(user !== null ? { 'zelkova-platform-user': user } : {}) },
    });
  }

  /** Registers an adapter through the admin route, as Alice in the console. */
  async function register(h: ServerHarness, name: string): Promise<{ id: string; credential: string }> {
    const response = await send(h, '/v1/admin/adapters', { method: 'POST', cookie: h.alice.cookie, body: { name, provider: 'slack', tenant: name } });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ registration: { id: string }; credential: string }>();
    return { id: body.registration.id, credential: body.credential };
  }

  async function link(h: ServerHarness, accountId: string, tenant: string, user: string): Promise<void> {
    await h.pg.query(
      `insert into linked_identities (id, account_id, provider, tenant, external_id, verified_via, verified_at)
       values ($1, $2, 'slack', $3, $4, 'channel-code', now())`,
      [ids('lnk'), accountId, tenant, user],
    );
  }

  it('an adapter that calls GET /v1/runs for an unlinked user gets 401 not_linked', async () => {
    const h = await open();
    const { credential } = await register(h, 'slack-unlinked');
    const response = await adapter(h, '/v1/runs', credential, 'U-nobody');
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'unauthenticated', details: { reason: 'not_linked' } } });
  });

  it('starts a run for a linked platform user, with via adapter and the account of the link', async () => {
    const h = await open();
    const { id, credential } = await register(h, 'slack-run');
    await link(h, h.bob.id, 'slack-run', 'U-bob');
    const started = await adapter(h, '/v1/workflows/monthly-sales-report/runs', credential, 'U-bob', {
      method: 'POST',
      body: { input: { month: '2026-12' } },
    });
    expect(started.statusCode).toBe(202);
    const { rows } = await h.pg.query<{ caller_account_id: string; caller: { via: Record<string, unknown> } }>(
      'select caller_account_id, caller from runs where id = $1',
      [started.json<{ id: string }>().id],
    );
    expect(rows[0]?.caller_account_id).toBe(h.bob.id);
    expect(rows[0]?.caller.via).toEqual({ kind: 'adapter', adapterId: id, platformUserId: 'U-bob' });
  });

  it('gives 403 session_required on a /v1/admin route, also for an owner', async () => {
    const h = await open();
    const { credential } = await register(h, 'slack-owner');
    await link(h, h.alice.id, 'slack-owner', 'U-alice');
    for (const url of ['/v1/admin/adapters', '/v1/admin/accounts']) {
      const response = await adapter(h, url, credential, 'U-alice');
      expect(response.statusCode, url).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
    }
  });

  it('refuses an adapter credential without the platform user header, and does not fall back to the cookie', async () => {
    const h = await open();
    const { credential } = await register(h, 'slack-header');
    const response = await send(h, '/v1/runs', { cookie: h.alice.cookie, headers: { authorization: `Bearer ${credential}` } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'unauthenticated', details: { reason: 'platform_user_required' } } });
  });

  it('lists, rotates and revokes a registration through the admin routes', async () => {
    const h = await open();
    const { id, credential } = await register(h, 'slack-admin');
    await link(h, h.bob.id, 'slack-admin', 'U-bob2');
    const listed = await send(h, '/v1/admin/adapters', { cookie: h.alice.cookie });
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ items: { id: string }[] }>().items.map((item) => item.id)).toContain(id);
    expect(listed.body).not.toContain(credential.slice(4));

    const rotated = await send(h, `/v1/admin/adapters/${id}/rotate`, { method: 'POST', cookie: h.alice.cookie });
    expect(rotated.statusCode).toBe(200);
    const next = rotated.json<{ credential: string }>().credential;
    expect((await adapter(h, '/v1/me', credential, 'U-bob2')).statusCode).toBe(401);
    const me = await adapter(h, '/v1/me', next, 'U-bob2');
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ via: 'adapter', account: { id: h.bob.id } });

    const revoked = await send(h, `/v1/admin/adapters/${id}`, { method: 'DELETE', cookie: h.alice.cookie });
    expect(revoked.statusCode).toBe(204);
    expect((await adapter(h, '/v1/me', next, 'U-bob2')).statusCode).toBe(401);
  });

  it('links a chat account through the link challenge routes, and removes the link through /v1/me/links', async () => {
    const h = await open();
    const { id, credential } = await register(h, 'slack-link');
    const { url } = await h.identity.links.startFromChannel(id as AdapterRegistrationId, 'U-link', 'bob.slack');
    const token = url.slice(url.lastIndexOf('/') + 1);

    const read = await send(h, `/v1/me/link-challenges/${token}`, { cookie: h.bob.cookie });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ provider: 'slack', displayName: 'bob.slack' });
    // The confirm needs a session. An adapter caller gets 403.
    await link(h, h.bob.id, 'slack-link', 'U-other');
    const byAdapter = await adapter(h, `/v1/me/link-challenges/${token}/confirm`, credential, 'U-other', { method: 'POST' });
    expect(byAdapter.statusCode).toBe(403);
    const confirmed = await send(h, `/v1/me/link-challenges/${token}/confirm`, { method: 'POST', cookie: h.bob.cookie });
    expect(confirmed.statusCode).toBe(200);
    const { code } = confirmed.json<{ code: string }>();
    expect(code).toMatch(/^\d{6}$/);
    expect(await h.identity.links.confirmFromChannel(id as AdapterRegistrationId, 'U-link', code)).toBe('linked');
    expect((await send(h, `/v1/me/link-challenges/${token}`, { cookie: h.bob.cookie })).statusCode).toBe(404);

    const listed = await send(h, '/v1/me/links', { cookie: h.bob.cookie });
    expect(listed.statusCode).toBe(200);
    const created = listed.json<{ items: { id: string; externalId: string; verifiedVia: string }[] }>().items.find((l) => l.externalId === 'U-link');
    expect(created).toMatchObject({ verifiedVia: 'channel-code' });
    expect((await send(h, `/v1/me/links/${created!.id}`, { method: 'DELETE', cookie: h.bob.cookie })).statusCode).toBe(204);
    const after = await adapter(h, '/v1/me', credential, 'U-link');
    expect(after.statusCode).toBe(401);
    expect(after.json()).toMatchObject({ error: { details: { reason: 'not_linked' } } });
  });

  it('passes the link from Zelkova to identity, and refuses it without a session', async () => {
    const h = await open();
    const { credential } = await register(h, 'slack-start');
    await link(h, h.bob.id, 'slack-start', 'U-start');
    // The harness sets no identity.linkProviders, so identity refuses each provider.
    const start = await send(h, '/v1/me/links', { method: 'POST', cookie: h.bob.cookie, body: { provider: 'slack' } });
    expect(start.statusCode).toBe(400);
    expect(start.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'provider' } } });
    const callback = await send(h, '/v1/me/links/callback', { method: 'POST', cookie: h.bob.cookie, body: { state: 'unknown', code: 'c' } });
    expect(callback.statusCode).toBe(404);
    const byAdapter = await adapter(h, '/v1/me/links', credential, 'U-start', { method: 'POST', body: { provider: 'slack' } });
    expect(byAdapter.statusCode).toBe(403);
    const noBody = await send(h, '/v1/me/links/callback', { method: 'POST', cookie: h.bob.cookie, body: { state: 'unknown' } });
    expect(noBody.statusCode).toBe(400);
  });

  /** The blocks of the automatic link by email for the tenant. */
  async function blocks(h: ServerHarness, tenant: string): Promise<string[]> {
    const { rows } = await h.pg.query<{ external_id: string }>('select external_id from link_blocks where tenant = $1', [tenant]);
    return rows.map((row) => row.external_id);
  }

  it('lets an administrator list and remove the links of a different account, and remove the block, through the admin routes', async () => {
    const h = await open();
    const { credential } = await register(h, 'slack-admin-links');
    await link(h, h.bob.id, 'slack-admin-links', 'U-admin-links');

    const listed = await send(h, `/v1/admin/accounts/${h.bob.id}/links`, { cookie: h.alice.cookie });
    expect(listed.statusCode).toBe(200);
    // Other tests of the file link Bob too, so the test reads only its own tenant.
    const ofTenant = (body: { items: { id: string; tenant: string }[] }) => body.items.filter((item) => item.tenant === 'slack-admin-links');
    const items = ofTenant(listed.json());
    expect(items).toEqual([expect.objectContaining({ accountId: h.bob.id, provider: 'slack', tenant: 'slack-admin-links', externalId: 'U-admin-links' })]);

    const removed = await send(h, `/v1/admin/links/${items[0]!.id}`, { method: 'DELETE', cookie: h.alice.cookie });
    expect(removed.statusCode).toBe(204);
    expect((await adapter(h, '/v1/me', credential, 'U-admin-links')).statusCode).toBe(401);
    expect(ofTenant((await send(h, `/v1/admin/accounts/${h.bob.id}/links`, { cookie: h.alice.cookie })).json())).toEqual([]);
    expect(await blocks(h, 'slack-admin-links')).toEqual(['U-admin-links']);
    const again = await send(h, `/v1/admin/links/${items[0]!.id}`, { method: 'DELETE', cookie: h.alice.cookie });
    expect(again.statusCode).toBe(404);

    // The list names the account of the removed link and the administrator who removed it.
    const blockList = async (): Promise<LinkBlock[]> => {
      const response = await send(h, '/v1/admin/link-blocks?limit=200', { cookie: h.alice.cookie });
      expect(response.statusCode).toBe(200);
      return response.json<LinkBlockPage>().items.filter((item) => item.tenant === 'slack-admin-links');
    };
    expect(await blockList()).toEqual([
      {
        provider: 'slack',
        tenant: 'slack-admin-links',
        externalId: 'U-admin-links',
        displayName: null,
        account: { id: h.bob.id, displayName: expect.any(String), email: expect.any(String) },
        blockedBy: { id: h.alice.id, displayName: expect.any(String), email: expect.any(String) },
        createdAt: expect.any(String),
      },
    ]);

    const url = '/v1/admin/link-blocks?provider=slack&tenant=slack-admin-links&externalId=U-admin-links';
    const unblocked = await send(h, url, { method: 'DELETE', cookie: h.alice.cookie });
    expect(unblocked.statusCode).toBe(204);
    expect(await blocks(h, 'slack-admin-links')).toEqual([]);
    expect(await blockList()).toEqual([]);
    // A chat account without a block does not change.
    expect((await send(h, url, { method: 'DELETE', cookie: h.alice.cookie })).statusCode).toBe(204);

    const noTenant = await send(h, '/v1/admin/link-blocks?provider=slack&externalId=U-admin-links', { method: 'DELETE', cookie: h.alice.cookie });
    expect(noTenant.statusCode).toBe(400);
    expect(noTenant.json()).toMatchObject({ error: { code: 'invalid_input', details: { part: 'query' } } });
  });

  it('pages the blocks, the newest first, with the cursor of the page before', async () => {
    const h = await open();
    // A time in the future puts the blocks of this test before the blocks of the other tests.
    const later = Date.now() + 24 * 60 * 60_000;
    for (const [user, offset] of [['U-page-1', 0], ['U-page-2', 1], ['U-page-3', 1]] as const) {
      await h.pg.query(`insert into link_blocks (provider, tenant, external_id, blocked_by, created_at) values ('slack', 'slack-page', $1, $2, $3)`, [
        user,
        h.alice.id,
        new Date(later + offset),
      ]);
    }
    const first = await send(h, '/v1/admin/link-blocks?limit=2', { cookie: h.alice.cookie });
    expect(first.statusCode).toBe(200);
    const page = first.json<LinkBlockPage>();
    expect(page.items.map((item) => item.externalId)).toEqual(['U-page-3', 'U-page-2']);
    const second = await send(h, `/v1/admin/link-blocks?limit=2&cursor=${page.next!}`, { cookie: h.alice.cookie });
    expect(second.json<LinkBlockPage>().items[0]).toMatchObject({ externalId: 'U-page-1', account: null, displayName: null });

    for (const query of ['limit=0', 'limit=201', 'cursor=x']) {
      const bad = await send(h, `/v1/admin/link-blocks?${query}`, { cookie: h.alice.cookie });
      expect(bad.statusCode, query).toBe(400);
      expect(bad.json()).toMatchObject({ error: { code: 'invalid_input' } });
    }
    await h.pg.query(`delete from link_blocks where tenant = 'slack-page'`);
  });

  it('refuses the link admin routes to a member, also for the own links, and to a caller without a session', async () => {
    const h = await open();
    await link(h, h.bob.id, 'slack-member-links', 'U-member-links');
    await h.pg.query(`insert into link_blocks (provider, tenant, external_id, blocked_by) values ('slack', 'slack-member-links', 'U-blocked', $1)`, [
      h.alice.id,
    ]);
    const { rows } = await h.pg.query<{ id: string }>(`select id from linked_identities where tenant = 'slack-member-links'`);
    const routes: [NonNullable<Send['method']>, string][] = [
      ['GET', `/v1/admin/accounts/${h.bob.id}/links`],
      ['GET', '/v1/admin/link-blocks'],
      ['DELETE', `/v1/admin/links/${rows[0]!.id}`],
      ['DELETE', '/v1/admin/link-blocks?provider=slack&tenant=slack-member-links&externalId=U-blocked'],
    ];
    for (const [method, url] of routes) {
      const response = await send(h, url, { method, cookie: h.bob.cookie });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:accounts'] } } });
    }

    const grant: Caller = { accountId: h.alice.id, accountKind: 'person', via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' } };
    const server = h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    for (const [method, url] of routes) {
      const response = await send(h, url, { server, method });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
    }
    expect((await h.pg.query(`select id from linked_identities where tenant = 'slack-member-links'`)).rows).toHaveLength(1);
    expect(await blocks(h, 'slack-member-links')).toEqual(['U-blocked']);
  });

  it('refuses the admin routes to a member without zelkova:adapters', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/adapters', { method: 'POST', cookie: h.bob.cookie, body: { name: 'slack-bob', provider: 'slack' } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:adapters'] } } });
  });
});

describe('GET /v1/admin/connections', () => {
  const CONNECTIONS: ConnectionView[] = [
    { adapter: 'crm-db', kind: 'postgres', secret: 'connection.crm-db', status: 'available', lastErrorCode: null, lastErrorAt: null },
    { adapter: 'files', kind: 'gdrive', secret: null, status: 'unavailable', lastErrorCode: 'source_unavailable', lastErrorAt: '2026-12-05T01:00:00.000Z' },
  ];

  /** A server whose access management returns `CONNECTIONS`. */
  const withConnections = (h: ServerHarness, changes: Partial<ServerOptions> = {}): RunningServer =>
    h.serverWith({ access: { ...h.access, connections: () => CONNECTIONS }, ...changes });

  it('returns access.connections() to an owner with zelkova:adapters, and no model without an LLM provider', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/connections', { server: withConnections(h), cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: CONNECTIONS, models: [] });
  });

  it('returns the availability and the last error of each model', async () => {
    const h = await open();
    const view = { allowed: true, capabilities: null, price: null };
    const llm: ServerOptions['llm'] = {
      models: async () => [
        { ...view, name: 'default', kind: 'anthropic', available: true, lastErrorCode: null, lastErrorAt: null },
        { ...view, name: 'fast', kind: 'openai', available: false, lastErrorCode: 'source_unavailable', lastErrorAt: '2026-12-05T01:00:00.000Z' },
      ],
      admin: { setAllowed: async () => {}, setBudget: async () => {}, budgets: async () => [], usage: async () => [] },
    };
    const response = await send(h, '/v1/admin/connections', { server: withConnections(h, { llm }), cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json<ConnectionList>().models).toEqual([
      { name: 'default', kind: 'anthropic', status: 'available', lastErrorCode: null, lastErrorAt: null },
      { name: 'fast', kind: 'openai', status: 'unavailable', lastErrorCode: 'source_unavailable', lastErrorAt: '2026-12-05T01:00:00.000Z' },
    ]);
  });

  it('refuses a member without zelkova:adapters', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/connections', { server: withConnections(h), cookie: h.bob.cookie });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:adapters'] } } });
  });

  it('gives 403 with session_required to an OAuth token of an owner', async () => {
    const h = await open();
    const grant: Caller = { accountId: h.alice.id, accountKind: 'person', via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' } };
    const server = withConnections(h, { identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    const response = await send(h, '/v1/admin/connections', { server });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
  });
});

describe('GET /v1/admin/connections/:adapter', () => {
  const DETAILS: ConnectionDetails = {
    adapter: 'crm-db',
    kind: 'postgres',
    secret: 'connection.crm-db',
    status: 'available',
    lastErrorCode: null,
    lastErrorAt: null,
    type: 'database',
    source: [{ name: 'Host', value: 'db.internal' }],
    operations: [{ name: 'find', effect: 'read', statement: 'select 1' }],
    grants: { status: 'read', items: [{ name: 'public.accounts', rights: ['select'], note: null }], truncated: false },
  };
  const url = '/v1/admin/connections/crm-db';

  /** A server whose access management knows one adapter. `asked` holds each name that a route asked for. */
  const withDetails = (h: ServerHarness, asked: string[] = [], changes: Partial<ServerOptions> = {}): RunningServer =>
    h.serverWith({
      access: {
        ...h.access,
        connectionDetails: async (name) => {
          asked.push(name);
          if (name !== 'crm-db') throw new ZelkovaError('not_found', 'No adapter.');
          return DETAILS;
        },
      },
      ...changes,
    });

  it('returns access.connectionDetails() to an owner, 404 for an unknown adapter and 400 for a bad name', async () => {
    const h = await open();
    const server = withDetails(h);
    const response = await send(h, url, { server, cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(DETAILS);
    expect((await send(h, '/v1/admin/connections/other', { server, cookie: h.alice.cookie })).statusCode).toBe(404);
    expect((await send(h, '/v1/admin/connections/Not%20a%20name', { server, cookie: h.alice.cookie })).statusCode).toBe(400);
  });

  it('refuses a member and an OAuth token of an owner, and reads nothing from the source', async () => {
    const h = await open();
    const asked: string[] = [];
    const member = await send(h, url, { server: withDetails(h, asked), cookie: h.bob.cookie });
    expect(member.statusCode).toBe(403);
    expect(member.json()).toMatchObject({ error: { code: 'permission_denied', details: { missing: ['zelkova:adapters'] } } });

    const grant: Caller = { accountId: h.alice.id, accountKind: 'person', via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' } };
    const server = withDetails(h, asked, { identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    const token = await send(h, url, { server });
    expect(token.statusCode).toBe(403);
    expect(token.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
    expect(asked).toEqual([]);
  });
});

@DataContext('crm', { restricted: { models: ['private'] } })
class RestrictedCrm {
  @Operation({ input: z.object({ email: z.string() }), permissions: ['crm:read'] })
  async customerByEmail(input: { email: string }) {
    return { email: input.email };
  }
}

@DataContext('archive')
class OpenArchive {
  @Operation({ input: z.object({}), permissions: ['archive:read'], onSourceFailure: 'partial' })
  async files() {
    return [];
  }
}

describe('GET /v1/admin/contexts', () => {
  /** A server with a real tools module over two contexts. `describe()` calls no operation, so it needs no access management. */
  const withContexts = (h: ServerHarness, changes: Partial<ServerOptions> = {}): RunningServer => {
    const contexts = defineContexts([RestrictedCrm, OpenArchive], { adapters: defineAdapters({}), models: ['private'] });
    const tools = createTools({
      tools: defineTools(
        [
          fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
          fromOperation('archive.files', { name: 'archive_files', description: 'List the archived files' }),
        ],
        { contexts },
      ),
      data: createData({ contexts, access: {} as never }),
      access: {} as never,
      hooks: runHooks,
      logger: { write() {} },
    });
    return h.serverWith({ tools, ...changes });
  };

  it('an owner sees the restricted crm context with its models, and a member gets 403', async () => {
    const h = await open();
    const server = withContexts(h);
    const response = await send(h, '/v1/admin/contexts', { server, cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    const body = response.json<ToolsDescription>();
    // Both lists are in name order.
    expect(body.contexts.map((context) => context.name)).toEqual(['archive', 'crm']);
    expect(body.contexts[1]).toEqual({
      name: 'crm',
      restrictedModels: ['private'],
      adapters: [],
      operations: [{ name: 'customerByEmail', permissions: ['crm:read'], effect: 'read', onSourceFailure: 'fail' }],
    });
    expect(body.contexts[0]).toMatchObject({ restrictedModels: null, operations: [{ name: 'files', onSourceFailure: 'partial' }] });
    expect(body.tools.map((tool) => tool.name)).toEqual(['archive_files', 'lookup_customer']);
    expect(body.tools[1]).toEqual({ name: 'lookup_customer', description: 'Find a customer by email address', effect: 'read', permissions: ['crm:read'], repeatSafe: true });

    const member = await send(h, '/v1/admin/contexts', { server, cookie: h.bob.cookie });
    expect(member.statusCode).toBe(403);
    expect(member.json()).toMatchObject({ error: { code: 'permission_denied' } });
  });

  it('answers an admin who is not the owner', async () => {
    const h = await open();
    // The harness is shared, so Bob becomes a member again at the end.
    await h.pg.query(`update accounts set system_role = 'admin' where id = $1`, [h.bob.id]);
    try {
      const response = await send(h, '/v1/admin/contexts', { server: withContexts(h), cookie: h.bob.cookie });
      expect(response.statusCode).toBe(200);
    } finally {
      await h.pg.query(`update accounts set system_role = 'member' where id = $1`, [h.bob.id]);
    }
  });

  it('records the refusal of a member as an access.denied entry with the attempt admin:contexts', async () => {
    const h = await open();
    const since = new Date().toISOString();
    const response = await send(h, '/v1/admin/contexts', { server: withContexts(h), cookie: h.bob.cookie });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ error: { details?: unknown } }>().error.details).toBeUndefined();

    await h.logger.flush();
    const denied = await send(h, `/v1/admin/logs?kind=access.denied&account=${h.bob.id}&since=${encodeURIComponent(since)}`, {
      cookie: h.alice.cookie,
    });
    expect(denied.json<LogPage>().items).toEqual([
      expect.objectContaining({ kind: 'access.denied', accountId: h.bob.id, name: 'admin:contexts', meta: { via: 'session' } }),
    ]);
  });

  it('answers empty lists without a tools module', async () => {
    const h = await open();
    const response = await send(h, '/v1/admin/contexts', { cookie: h.alice.cookie });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ contexts: [], tools: [] });
  });

  it('gives 403 with session_required to an OAuth token of an owner', async () => {
    const h = await open();
    const grant: Caller = { accountId: h.alice.id, accountKind: 'person', via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' } };
    const server = withContexts(h, { identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
    const response = await send(h, '/v1/admin/contexts', { server });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
  });
});

describe('GET /v1/admin/system', () => {
  it('gives the provider, the last migration, the run counts and the instances, and refuses a member', async () => {
    const h = await open();
    // The harness is shared, so the test reads the counts before its own runs.
    const before = (await send(h, '/v1/admin/system', { cookie: h.alice.cookie })).json<SystemInfo>().stats!.byStatus;
    await startRun(h);
    await startRun(h);
    // Three rows of the instances table: a live one, a lost one and a stopped one.
    const prefix = ids('req');
    const health = { status: 'degraded', buffered: 3, droppedLast5m: 7, lastWriteError: { at: '2026-12-01T00:00:00.000Z', error: 'timeout' } };
    await h.pg.query(
      `insert into instances (id, host, version, started_at, last_seen_at, stopped_at, running, logger) values
        ($1 || '-a', 'host-a', '1.2.0', now() - interval '1 hour', now(), null, 2, $2::jsonb),
        ($1 || '-b', 'host-b', '1.1.0', now() - interval '2 hours', now() - interval '10 minutes', null, 1, null),
        ($1 || '-c', 'host-c', '1.0.0', now() - interval '3 hours', now() - interval '2 hours', now() - interval '2 hours', 0, null)`,
      [prefix, JSON.stringify(health)],
    );
    const { rows } = await h.pg.query<{ id: string; applied_at: Date }>('select id, applied_at from schema_migrations order by applied_at desc, id desc limit 1');

    const oldest = await h.pg.query<{ created_at: Date }>(`select created_at from runs where status = 'queued' order by id limit 1`);
    const createdAt = new Date(oldest.rows[0]!.created_at).getTime();
    const sentAt = Date.now();
    const response = await send(h, '/v1/admin/system', { cookie: h.alice.cookie });
    const receivedAt = Date.now();
    expect(response.statusCode).toBe(200);
    // The harness opens the store with the env provider. The body holds no key, no key reference and no data key.
    const body = response.json<SystemInfo>();
    expect(Object.keys(body).sort()).toEqual(['lastMigration', 'masterKeyProvider', 'stats']);
    expect(body.masterKeyProvider).toBe('env');
    expect(body.lastMigration).toEqual({ id: rows[0]!.id, appliedAt: new Date(rows[0]!.applied_at).toISOString() });
    expect(body.stats?.byStatus).toEqual({ ...before, queued: before.queued + 2 });
    // The age of the oldest queued run, in seconds, from the system clock of the harness.
    expect(body.stats?.oldestQueuedSeconds).toBeGreaterThanOrEqual((sentAt - createdAt) / 1_000);
    expect(body.stats?.oldestQueuedSeconds).toBeLessThanOrEqual((receivedAt - createdAt) / 1_000);
    const mine = body.stats!.instances.filter((i) => i.id.startsWith(prefix));
    expect(mine.map((i) => [i.id, i.host, i.version, i.running, i.state])).toEqual([
      [`${prefix}-a`, 'host-a', '1.2.0', 2, 'live'],
      [`${prefix}-b`, 'host-b', '1.1.0', 1, 'lost'],
      [`${prefix}-c`, 'host-c', '1.0.0', 0, 'stopped'],
    ]);
    expect(mine[0]!.logger).toEqual(health);
    expect(Date.parse(mine[0]!.lastSeenAt)).toBeGreaterThan(Date.parse(mine[0]!.startedAt));
    expect(mine[1]!.logger).toBeNull();

    const since = new Date().toISOString();
    const member = await send(h, '/v1/admin/system', { cookie: h.bob.cookie });
    expect(member.statusCode).toBe(403);
    expect(member.json()).toMatchObject({ error: { code: 'permission_denied' } });
    await h.logger.flush();
    const denied = await send(h, `/v1/admin/logs?kind=access.denied&account=${h.bob.id}&since=${encodeURIComponent(since)}`, {
      cookie: h.alice.cookie,
    });
    expect(denied.json<LogPage>().items).toEqual([expect.objectContaining({ kind: 'access.denied', accountId: h.bob.id, name: 'admin:system' })]);
  });

  it('gives an administrator without zelkova:runs-all no run counts and no instances, and writes no access.denied entry', async () => {
    const h = await open();
    await startRun(h);
    // An administrator with zelkova:logs only. The built-in roles give each administrator zelkova:runs-all.
    const server = h.serverWith({
      access: { ...h.access, effectivePermissions: async () => new Set(['zelkova:logs']), requireAdministrator: async () => {} },
    });
    const since = new Date().toISOString();
    const response = await send(h, '/v1/admin/system', { cookie: h.alice.cookie, server });
    expect(response.statusCode).toBe(200);
    expect(response.json<SystemInfo>()).toMatchObject({ masterKeyProvider: 'env', stats: null });
    expect(response.json<SystemInfo>().lastMigration).not.toBeNull();
    await h.logger.flush();
    const denied = await send(h, `/v1/admin/logs?kind=access.denied&since=${encodeURIComponent(since)}`, { cookie: h.alice.cookie });
    expect(denied.json<LogPage>().items).toEqual([]);
  });

  it('refuses runs.stats without zelkova:runs-all', async () => {
    const h = await open();
    const bob: Caller = { accountId: h.bob.id, accountKind: 'person', via: { kind: 'session' } };
    await expect(h.access.scope(() => h.runtime.runs.stats(bob))).rejects.toMatchObject({ code: 'permission_denied' });
    const alice: Caller = { accountId: h.alice.id, accountKind: 'person', via: { kind: 'session' } };
    await expect(h.access.scope(() => h.runtime.runs.stats(alice))).resolves.toHaveProperty('byStatus');
  });
});

describe('service accounts on /v1', () => {
  /** A request of a program: the token, no cookie and no Origin header. */
  function bearer(h: ServerHarness, url: string, token: string, options: Omit<Send, 'cookie' | 'origin'> = {}) {
    return send(h, url, { ...options, origin: null, headers: { ...options.headers, authorization: `Bearer ${token}` } });
  }

  let next = 0;
  /** A service account with the role `reporter` and one credential, made through the API as Alice. */
  async function serviceWithCredential(h: ServerHarness) {
    next += 1;
    const created = await send(h, '/v1/admin/service-accounts', {
      method: 'POST',
      cookie: h.alice.cookie,
      body: { serviceName: `ci-${next}`, displayName: `CI ${next}`, appRoles: ['reporter'] },
    });
    expect(created.statusCode).toBe(201);
    const account = created.json<AdminAccount>();
    expect(account).toMatchObject({ kind: 'service', serviceName: `ci-${next}`, systemRole: 'member', status: 'active', unknownRoles: [] });
    const issued = await send(h, `/v1/admin/accounts/${account.id}/credentials`, { method: 'POST', cookie: h.alice.cookie });
    expect(issued.statusCode).toBe(201);
    return { account, credential: issued.json<IssuedServiceCredential>() };
  }

  /** The token request of a CI job, through the `/auth` mount. */
  async function tokenFor(h: ServerHarness, credential: IssuedServiceCredential): Promise<string> {
    const basic = Buffer.from(`${encodeURIComponent(credential.clientId)}:${encodeURIComponent(credential.clientSecret)}`).toString('base64');
    const response = await send(h, '/auth/oauth2/token', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource: API }).toString(),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ access_token: string }>().access_token;
  }

  it('starts a run with a token of client credentials, and records via service-credentials on the run', async () => {
    const h = await open();
    const { account, credential } = await serviceWithCredential(h);
    const token = await tokenFor(h, credential);
    const started = await bearer(h, '/v1/workflows/monthly-sales-report/runs', token, { method: 'POST', body: { input: { month: '2026-11' } } });
    expect(started.statusCode).toBe(202);
    const { rows } = await h.pg.query<{ caller_account_id: string; caller: { via: unknown } }>(
      'select caller_account_id, caller from runs where id = $1',
      [started.json<{ id: string }>().id],
    );
    expect(rows[0]).toMatchObject({ caller_account_id: account.id, caller: { via: { kind: 'service-credentials' } } });

    // No later response holds the secret.
    const list = await send(h, '/v1/admin/accounts?limit=200&kind=service', { cookie: h.alice.cookie });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(credential.clientSecret);
    const credentials = await send(h, `/v1/admin/accounts/${account.id}/credentials`, { cookie: h.alice.cookie });
    expect(credentials.statusCode).toBe(200);
    expect(credentials.json()).toEqual({
      items: [{ id: credential.id, clientId: credential.clientId, createdAt: expect.any(String), lastUsedAt: expect.any(String) }],
    });
    expect(credentials.body).not.toContain(credential.clientSecret);
    const logs = await send(h, '/v1/admin/logs?kind=admin', { cookie: h.alice.cookie });
    expect(logs.body).not.toContain(credential.clientSecret);
  });

  it('gives 403 session_required on each /v1/admin route to a token of client credentials', async () => {
    const h = await open();
    const { credential } = await serviceWithCredential(h);
    const token = await tokenFor(h, credential);
    const routes = Object.keys(ROUTE_DOCS).filter((route) => route.split(' ')[1]!.startsWith('/admin/'));
    expect(routes.length).toBeGreaterThan(10);
    for (const route of routes) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PUT' | 'DELETE', string];
      const url = `/v1${path.replace(/:[a-z]+/g, 'x')}`;
      const response = await bearer(h, url, token, { method, ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) });
      expect(response.statusCode, route).toBe(403);
      expect(response.json(), route).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
    }
  });

  it('refuses a revoked credential with 401, a suspended account with suspended, and a member on the routes', async () => {
    const h = await open();
    const { account, credential } = await serviceWithCredential(h);
    const token = await tokenFor(h, credential);
    expect((await bearer(h, '/v1/me', token)).statusCode).toBe(200);

    const suspended = await send(h, `/v1/admin/accounts/${account.id}/suspend`, { method: 'POST', cookie: h.alice.cookie, body: { reason: 'Paused.' } });
    expect(suspended.statusCode).toBe(204);
    const refused = await bearer(h, '/v1/me', token);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'suspended' } } });
    expect((await send(h, `/v1/admin/accounts/${account.id}/reactivate`, { method: 'POST', cookie: h.alice.cookie })).statusCode).toBe(204);

    const denied = await send(h, `/v1/admin/accounts/${account.id}/credentials`, { method: 'POST', cookie: h.bob.cookie });
    expect(denied.statusCode).toBe(403);
    expect((await send(h, `/v1/admin/credentials/${credential.id}`, { method: 'DELETE', cookie: h.bob.cookie })).statusCode).toBe(403);
    expect((await send(h, `/v1/admin/accounts/${account.id}/credentials`, { cookie: h.bob.cookie })).statusCode).toBe(403);

    const revoked = await send(h, `/v1/admin/credentials/${credential.id}`, { method: 'DELETE', cookie: h.alice.cookie });
    expect(revoked.statusCode).toBe(204);
    expect((await bearer(h, '/v1/me', token)).statusCode).toBe(401);
    expect((await send(h, '/v1/admin/credentials/svc_nope', { method: 'DELETE', cookie: h.alice.cookie })).statusCode).toBe(404);
  });
});
