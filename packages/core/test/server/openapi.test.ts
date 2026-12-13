import { Validator as JsonSchemaValidator } from '@cfworker/json-schema';
import type { Schema } from '@cfworker/json-schema';
import { Validator } from '@seriousme/openapi-schema-validator';
import { afterAll, describe, expect, it } from 'vitest';

import { createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { Caller, GrantId, StartableWorkflow } from '../../src/contracts/index.js';
import type { RunningServer } from '../../src/server/index.js';
import { SESSION_COOKIE_NAME, SESSION_ONLY_EXTENSION, buildOpenApiDocument, createOpenApiCache, routesFor } from '../../src/server/openapi.js';
import { ROUTE_DOCS } from '../../src/server/routes.js';
import { PUBLIC_URL, newServerHarness } from './support/harness.js';
import type { ServerHarness } from './support/harness.js';

const ids = createIdGenerator(systemClock);

type Operation = Record<string, unknown> & { requestBody?: { content: { 'application/json': { schema: { properties: { input: unknown } } } } } };
interface Document {
  openapi: string;
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
}

let shared: Promise<ServerHarness> | undefined;

afterAll(async () => {
  await (await shared)?.close();
});

function open(): Promise<ServerHarness> {
  shared ??= newServerHarness();
  return shared;
}

/** A server whose session authentication gives the caller of a client grant, as an OAuth bearer token does. */
function grantServer(h: ServerHarness): RunningServer {
  const grant: Caller = {
    accountId: h.alice.id,
    accountKind: 'person',
    via: { kind: 'grant', grantId: ids('grant') as GrantId, clientName: 'Claude' },
  };
  return h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => grant } } });
}

async function documentOf(server: RunningServer, cookie?: string): Promise<Document> {
  const response = await server.fastify.inject({ method: 'GET', url: '/v1/openapi.json', headers: cookie !== undefined ? { cookie } : {} });
  expect(response.statusCode).toBe(200);
  return response.json<Document>();
}

async function workflowsOf(server: RunningServer, cookie?: string): Promise<StartableWorkflow[]> {
  const response = await server.fastify.inject({ method: 'GET', url: '/v1/workflows', headers: cookie !== undefined ? { cookie } : {} });
  return response.json<{ items: StartableWorkflow[] }>().items;
}

/** The names of the workflows that have a start path in the document. */
function startable(document: Document): string[] {
  return Object.keys(document.paths)
    .map((path) => /^\/v1\/workflows\/([^/{}]+)\/runs$/.exec(path)?.[1])
    .filter((name): name is string => name !== undefined)
    .sort();
}

/** Each operation of the document as `METHOD /path`. */
function operations(document: Document): string[] {
  return Object.entries(document.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`));
}

/** Checks a value against a response schema of the document. */
function expectSchema(document: Document, name: string, value: unknown): void {
  const validator = new JsonSchemaValidator({ $ref: `#/components/schemas/${name}`, components: document.components } as Schema, '2020-12', false);
  const result = validator.validate(value);
  expect(result.errors, name).toEqual([]);
}

describe('GET /v1/openapi.json', () => {
  it('is a valid OpenAPI 3.1 document for an owner, a member and a client grant', async () => {
    const h = await open();
    const documents = [await documentOf(h.server, h.alice.cookie), await documentOf(h.server, h.bob.cookie), await documentOf(grantServer(h))];
    for (const document of documents) {
      expect(document.openapi).toBe('3.1.1');
      const result = await new Validator().validate(document as unknown as Record<string, unknown>);
      expect(result.errors).toBeUndefined();
      expect(result.valid).toBe(true);
    }
  });

  it('acceptance 16: a caller allowed two of five workflows sees the same two in GET /v1/workflows and the document', async () => {
    const h = await open();
    for (const server of [h.server, grantServer(h)]) {
      const cookie = server === h.server ? h.bob.cookie : undefined;
      const listed = (await workflowsOf(server, cookie)).map((workflow) => workflow.name);
      expect(listed).toEqual(['monthly-sales-report', 'weekly-digest']);
      expect(startable(await documentOf(server, cookie))).toEqual(listed);
    }
  });

  it('gives each start path the input schema of its workflow and the Idempotency-Key header', async () => {
    const h = await open();
    const document = await documentOf(h.server, h.alice.cookie);
    for (const workflow of await workflowsOf(h.server, h.alice.cookie)) {
      const operation = document.paths[`/v1/workflows/${workflow.name}/runs`]?.['post'];
      expect(operation?.requestBody?.content['application/json'].schema.properties.input, workflow.name).toEqual(workflow.inputSchema);
      expect(operation?.['parameters']).toEqual([expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false })]);
    }
  });

  it('lists the administration routes for an owner and not for a member', async () => {
    const h = await open();
    const owner = operations(await documentOf(h.server, h.alice.cookie));
    const member = operations(await documentOf(h.server, h.bob.cookie));
    for (const operation of ['GET /v1/admin/accounts', 'GET /v1/admin/secrets', 'GET /v1/admin/logs', 'GET /v1/admin/roles', 'GET /v1/admin/contexts', 'GET /v1/admin/system']) {
      expect(owner, operation).toContain(operation);
      expect(member, operation).not.toContain(operation);
    }
    // The description states each filter of the log query, the workflow filter too.
    const logs = (await documentOf(h.server, h.alice.cookie)).paths['/v1/admin/logs']?.['get'];
    expect(logs?.['parameters']).toContainEqual(expect.objectContaining({ name: 'workflow', in: 'query' }));
    // A member signed in with a session may still read and revoke the own client grants.
    expect(member).toContain('GET /v1/me/grants');
    expect(member).toContain('GET /v1/runs/{id}');
  });

  it('gives an owner in a session each route, and marks the session-only routes', async () => {
    const h = await open();
    const document = await documentOf(h.server, h.alice.cookie);
    const expected = Object.keys(ROUTE_DOCS)
      .filter((route) => route !== 'POST /workflows/:name/runs')
      .map((route) => route.replace(' ', ' /v1').replace(/:([A-Za-z]+)/g, '{$1}'));
    expect(operations(document).filter((operation) => !/^POST \/v1\/workflows\/[^/]+\/runs$/.test(operation)).sort()).toEqual(expected.sort());
    expect(document.paths['/v1/admin/accounts']?.['get']).toMatchObject({ security: [{ session: [] }], [SESSION_ONLY_EXTENSION]: true });
    expect(document.paths['/v1/runs/{id}']?.['get']?.[SESSION_ONLY_EXTENSION]).toBeUndefined();
  });

  it('gives a client grant no session-only route', async () => {
    const h = await open();
    const document = await documentOf(grantServer(h));
    for (const item of Object.values(document.paths)) {
      for (const operation of Object.values(item)) expect(operation[SESSION_ONLY_EXTENSION]).toBeUndefined();
    }
    expect(operations(document)).not.toContain('GET /v1/me/grants');
    expect(operations(document)).toContain('GET /v1/me');
  });

  it('lists the chat route only for a session caller and a chat service adapter', async () => {
    const h = await open();
    const chat = 'POST /v1/threads/{thread}/messages';
    expect(operations(await documentOf(h.server, h.bob.cookie))).toContain(chat);
    expect(operations(await documentOf(grantServer(h)))).not.toContain(chat);
    const listed = (['session', 'grant', 'adapter', 'service-credentials', 'schedule'] as const).filter((via) =>
      routesFor(via, new Set()).includes('POST /threads/:thread/messages'),
    );
    expect(listed).toEqual(['session', 'adapter']);
  });

  it('names the session cookie that identity sets, and the bearer token', async () => {
    const h = await open();
    expect(h.alice.cookie.split('=')[0]).toBe(SESSION_COOKIE_NAME);
    const document = (await documentOf(h.server, h.alice.cookie)) as Document & { components: { securitySchemes: unknown } };
    expect(document.components.securitySchemes).toMatchObject({
      session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE_NAME },
      bearer: { type: 'http', scheme: 'bearer' },
    });
  });

  it('answers 401 without a credential', async () => {
    const h = await open();
    const response = await h.server.fastify.inject({ method: 'GET', url: '/v1/openapi.json' });
    expect(response.statusCode).toBe(401);
  });

  it('acceptance 2 through the document: a repeat with the same Idempotency-Key returns the same run', async () => {
    const h = await open();
    const document = await documentOf(h.server, h.alice.cookie);
    const path = '/v1/workflows/monthly-sales-report/runs';
    expect(document.paths[path]?.['post']).toBeDefined();
    const key = `k1-${ids('req')}`;
    const post = () =>
      h.server.fastify.inject({
        method: 'POST',
        url: path,
        headers: { cookie: h.alice.cookie, origin: PUBLIC_URL, 'content-type': 'application/json', 'idempotency-key': key },
        payload: JSON.stringify({ input: { month: '2026-10' } }),
      });
    const first = await post();
    const second = await post();
    expect([first.statusCode, second.statusCode]).toEqual([202, 200]);
    expect(second.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
    expectSchema(document, 'RunView', first.json());
    expectSchema(document, 'RunView', second.json());
  });

  it('describes the bodies of the run routes, of GET /v1/workflows and of GET /v1/me', async () => {
    const h = await open();
    const document = await documentOf(h.server, h.alice.cookie);
    const get = async (url: string) => (await h.server.fastify.inject({ method: 'GET', url, headers: { cookie: h.alice.cookie } })).json();
    expectSchema(document, 'StartableWorkflowList', await get('/v1/workflows'));
    expectSchema(document, 'RunPage', await get('/v1/runs'));
    expectSchema(document, 'Me', await get('/v1/me'));
    expectSchema(document, 'AdminAccountPage', await get('/v1/admin/accounts'));
    expectSchema(document, 'ClientGrantList', await get('/v1/me/grants'));
  });

  it('describes the body of GET /v1/admin/link-blocks, with and without the account of the link', async () => {
    const h = await open();
    const document = await documentOf(h.server, h.alice.cookie);
    await h.pg.query(
      `insert into link_blocks (provider, tenant, external_id, blocked_by, display_name, account_id)
       values ('slack', 'openapi', 'U-named', $1, 'bob.slack', $2), ('slack', 'openapi', 'U-old', $1, null, null)`,
      [h.alice.id, h.bob.id],
    );
    const response = await h.server.fastify.inject({ method: 'GET', url: '/v1/admin/link-blocks', headers: { cookie: h.alice.cookie } });
    const body = response.json<{ items: { account: unknown }[] }>();
    expect(body.items.map((item) => item.account === null).sort()).toEqual([false, true]);
    expectSchema(document, 'LinkBlockPage', body);
  });
});

describe('the OpenAPI cache', () => {
  const workflow: StartableWorkflow = { name: 'report', description: 'A report.', version: 1, inputSchema: { type: 'object' } };

  it('gives callers with the same routes and workflows one document', () => {
    const cached = createOpenApiCache();
    const routes = routesFor('grant', new Set());
    const first = cached(routes, [workflow]);
    expect(cached(routes, [{ ...workflow }])).toBe(first);
    expect(cached(routes, [])).not.toBe(first);
    expect(cached(routesFor('session', new Set()), [workflow])).not.toBe(first);
    expect(first).toEqual(buildOpenApiDocument(routes, [workflow]));
  });
});
