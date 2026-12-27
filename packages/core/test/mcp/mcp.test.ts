import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { NonRetryableError, Workflow, ZelkovaModule, defineRoles } from '../../src/index.js';
import type { WorkflowContext } from '../../src/index.js';
import type { AccountId, Caller, RunId } from '../../src/contracts/index.js';
import { MCP_PROTOCOL_VERSION, TASKS_EXTENSION } from '../../src/mcp/index.js';
import { startTestInstance } from '../../src/testing/index.js';
import type { TestInstance } from '../../src/testing/index.js';

import { PASSWORD, acceptInvite, mcpRpc } from './support.js';
import type { RpcOptions } from './support.js';

// The MCP server, with tools/list and tools/call.
// The tests send raw JSON-RPC over HTTP, as Claude Code does, and use the SDK client once.

@Workflow({ name: 'greet', description: 'Greets a person.', input: z.object({ name: z.string() }), version: 1, permissions: [] })
class Greet {
  async run(input: { name: string }): Promise<unknown> {
    return { greeting: `Hello, ${input.name}.` };
  }
}

@Workflow({ name: 'double', description: 'Doubles a number.', input: z.number(), version: 1, permissions: [] })
class Double {
  async run(input: number): Promise<unknown> {
    return input * 2;
  }
}

@Workflow({ name: 'ask-month', description: 'Asks for a month.', input: z.object({}), version: 1, permissions: [] })
class AskMonth {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const month = await ctx.waitForInput({ question: 'Which month?', schema: z.string() });
    return { month };
  }
}

@Workflow({ name: 'slow', description: 'Takes about two seconds.', input: z.object({}), version: 1, permissions: [] })
class Slow {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    await ctx.step('sleep', () => new Promise((resolve) => setTimeout(() => resolve(null), 2_000)));
    return { done: true };
  }
}

@Workflow({ name: 'broken', description: 'Always fails.', input: z.object({}), version: 1, permissions: [] })
class Broken {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('fail', async () => {
      throw new NonRetryableError('The source is gone.');
    });
  }
}

@Workflow({ name: 'payroll', description: 'Needs a permission.', input: z.object({}), version: 1, permissions: ['finance:run'] })
class Payroll {
  async run(): Promise<unknown> {
    return {};
  }
}

@ZelkovaModule({ workflows: [Greet, Double, AskMonth, Slow, Broken, Payroll], roles: defineRoles({ payroll: ['finance:run'] }) })
class McpModule {}

let dir: string;
let instance: TestInstance;
let token: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-test-mcp-'));
  instance = await startTestInstance(McpModule, { cwd: dir, consoleRoot: null, env: { ZELKOVA__MCP__QUICK_RUN_WAIT: '1s', ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' } });
  const { inviteUrl } = await instance.app.modules()!.identity.createOwner({ email: 'ada@example.com', displayName: 'Ada' });
  await acceptInvite(instance.url, inviteUrl);
  token = (await instance.accessToken({ email: 'ada@example.com', password: PASSWORD, resource: 'mcp' })).accessToken;
}, 60_000);

afterAll(async () => {
  await instance?.close();
  await rm(dir, { recursive: true, force: true });
});

/** Sends one JSON-RPC request to /mcp. Without a token in the options, the request uses the token of Ada. */
async function rpc(method: string, params: Record<string, unknown> = {}, options: Partial<RpcOptions> = {}) {
  return mcpRpc(instance.url, method, params, { ...options, token: options.token === undefined ? token : options.token });
}

async function runCount(): Promise<number> {
  const db = instance.app.modules()!.store.db;
  const row = await db.selectFrom('runs').select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow();
  return Number(row.n);
}

describe('the MCP server', () => {
  it('answers a request without a token with 401 and the resource metadata', async () => {
    const response = await rpc('tools/list', {}, { token: null });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${instance.url}/.well-known/oauth-protected-resource/mcp"`,
    );
    const metadata = await fetch(`${instance.url}/.well-known/oauth-protected-resource/mcp`);
    expect(metadata.status).toBe(200);
  });

  it('refuses a token for /v1 with the same 401', async () => {
    const api = await instance.accessToken({ email: 'ada@example.com', password: PASSWORD, resource: 'v1' });
    const response = await rpc('tools/list', {}, { token: api.accessToken });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('refuses a token of the client credentials of a service account for /v1 with the same 401', async () => {
    const { identity } = instance.app.modules()!;
    const db = instance.app.modules()!.store.db;
    const ada = await db.selectFrom('accounts').select('id').where('email', '=', 'ada@example.com').executeTakeFirstOrThrow();
    const actor: Caller = { accountId: ada.id as AccountId, accountKind: 'person', via: { kind: 'session' } };
    const account = await identity.admin.createServiceAccount(actor, { serviceName: 'mcp-ci', displayName: 'MCP CI' });
    const credential = await identity.admin.issueServiceCredential(actor, account.id);
    const basic = Buffer.from(`${encodeURIComponent(credential.clientId)}:${encodeURIComponent(credential.clientSecret)}`).toString('base64');
    const issued = await fetch(`${instance.url}/auth/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource: `${instance.url}/v1` }).toString(),
    });
    expect(issued.status).toBe(200);
    const { access_token: api } = (await issued.json()) as { access_token: string };
    const response = await rpc('tools/list', {}, { token: api });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('answers GET /mcp with 405', async () => {
    const response = await fetch(`${instance.url}/mcp`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(405);
  });

  it('refuses the protocol 2025-11-25 with HTTP 400 and names 2026-07-28', async () => {
    const response = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } }, { version: '2025-11-25' });
    expect(response.status).toBe(400);
    expect(response.body['error']?.code).toBe(-32022);
    expect(JSON.stringify(response.body['error'])).toContain(MCP_PROTOCOL_VERSION);
  });

  it('lists one tool for each workflow that the caller may start, with a private cache time', async () => {
    const response = await rpc('tools/list');
    expect(response.status).toBe(200);
    const result = response.body['result'];
    const names = (result.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toEqual(['ask-month', 'broken', 'double', 'greet', 'slow']);
    const greet = result.tools.find((tool: { name: string }) => tool.name === 'greet');
    expect(greet.description).toBe('Greets a person.');
    expect(greet.inputSchema).toMatchObject({ type: 'object', properties: { name: { type: 'string' } } });
    const double = result.tools.find((tool: { name: string }) => tool.name === 'double');
    expect(double.inputSchema).toMatchObject({ type: 'object', properties: { input: { type: 'number' } }, required: ['input'] });
    expect(result.ttlMs).toBe(60_000);
    expect(result.cacheScope).toBe('private');
  });

  it('returns the result of a quick run directly, with no task', async () => {
    const response = await rpc('tools/call', { name: 'greet', arguments: { name: 'Ada' } });
    expect(response.status).toBe(200);
    const result = response.body['result'];
    expect(result.resultType).toBe('complete');
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ greeting: 'Hello, Ada.' });
    expect(JSON.parse(result.content[0].text)).toEqual({ greeting: 'Hello, Ada.' });

    const runs = await instance.app.modules()!.store.db.selectFrom('runs').select(['trigger', 'workflow']).where('workflow', '=', 'greet').execute();
    expect(runs).toEqual([{ trigger: 'mcp', workflow: 'greet' }]);
  });

  it('gives the argument input to a workflow whose input is not an object', async () => {
    const response = await rpc('tools/call', { name: 'double', arguments: { input: 21 } });
    const result = response.body['result'];
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe('42');
    expect(result.structuredContent).toBeUndefined();
  });

  it('returns a task for a run that waits, with the console link in the status message', async () => {
    const response = await rpc('tools/call', { name: 'ask-month', arguments: {} });
    const result = response.body['result'];
    expect(result.resultType).toBe('task');
    expect(result.status).toBe('input_required');
    expect(result.taskId).toMatch(/^run_/);
    expect(result.statusMessage).toContain('Which month?');
    expect(result.statusMessage).toContain(`${instance.url}/runs/${result.taskId}`);
    expect(result.ttlMs).toBeNull();
    expect(result.pollIntervalMs).toBe(2_000);
    expect(result.inputRequests).toBeUndefined();
  });

  it('returns a working task for a run that does not end within mcp.quickRunWait', async () => {
    const started = Date.now();
    const response = await rpc('tools/call', { name: 'slow', arguments: {} });
    const result = response.body['result'];
    expect(result.resultType).toBe('task');
    expect(result.status).toBe('working');
    expect(result.statusMessage).toContain(`${instance.url}/runs/${result.taskId}`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('returns a tool error with the error body for a run that failed', async () => {
    const response = await rpc('tools/call', { name: 'broken', arguments: {} });
    const result = response.body['result'];
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'non_retryable', message: 'The source is gone.', details: { step: 'fail' } });
    expect(result.structuredContent.error.runId).toMatch(/^run_/);
  });

  it('returns invalid_input and permission_denied as tool errors, and starts no run', async () => {
    const before = await runCount();
    const invalid = (await rpc('tools/call', { name: 'greet', arguments: { name: 7 } })).body['result'];
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent.error.code).toBe('invalid_input');
    const denied = (await rpc('tools/call', { name: 'payroll', arguments: {} })).body['result'];
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent.error.code).toBe('permission_denied');
    expect(await runCount()).toBe(before);
  });

  describe('for a client without the Tasks extension', () => {
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const response = await rpc('tools/call', { name, arguments: args }, { capabilities: {} });
      expect(response.status).toBe(200);
      const result = response.body['result'];
      expect(result.resultType).not.toBe('task');
      return result;
    };

    it('returns the result of a quick run', async () => {
      const result = await call('greet', { name: 'Ada' });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({ greeting: 'Hello, Ada.' });
    });

    it('returns a tool error for a run that failed', async () => {
      const result = await call('broken');
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.code).toBe('non_retryable');
    });

    it('returns a message with the console link for a slow run, and the run continues', async () => {
      const result = await call('slow');
      expect(result.isError).toBe(false);
      const text: string = result.content[0].text;
      expect(text).toContain('is still in progress');
      expect(text).toContain('Do not call this tool again');
      const id = /run_[A-Za-z0-9_-]+/.exec(text)![0];
      expect(text).toContain(`${instance.url}/runs/${id}`);
      const db = instance.app.modules()!.store.db;
      await expect
        .poll(async () => (await db.selectFrom('runs').select('status').where('id', '=', id as RunId).executeTakeFirstOrThrow()).status, { timeout: 15_000 })
        .toBe('succeeded');
    });

    it('returns the question and the console link for a run that waits', async () => {
      const result = await call('ask-month');
      expect(result.isError).toBe(false);
      expect(result.content[0].text).toContain('The question: Which month?');
      expect(result.content[0].text).toContain(`${instance.url}/runs/run_`);
      expect(result.content[0].text).toContain('Do not call this tool again');
    });
  });

  it('serves the SDK client on 2026-07-28', async () => {
    const client = new Client(
      { name: 'sdk-client', version: '0.0.0' },
      { capabilities: { extensions: { [TASKS_EXTENSION]: {} } }, versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(`${instance.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    try {
      expect(client.getServerCapabilities()?.extensions).toHaveProperty([TASKS_EXTENSION]);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain('greet');
      const result = await client.callTool({ name: 'greet', arguments: { name: 'Bo' } });
      expect(result.structuredContent).toEqual({ greeting: 'Hello, Bo.' });
    } finally {
      await client.close();
    }
  });
});
