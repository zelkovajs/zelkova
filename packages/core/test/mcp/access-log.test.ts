import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mcpCallOf } from '../../src/mcp/index.js';
import type { RunningServer } from '../../src/server/index.js';
import { MCP, flow } from '../identity/support/oauth.js';
import { newServerHarness } from '../server/support/harness.js';
import type { ServerHarness } from '../server/support/harness.js';

import { rpcRequest } from './support.js';

// The access log line of an /mcp
// request holds the MCP method, and the run ID of a tasks/* method. It holds no other
// field of the body. The harness keeps each line of standard output.

let h: ServerHarness;
let server: RunningServer;
let token: string;

beforeAll(async () => {
  h = await newServerHarness();
  // No quick-run wait: the test executor never ends a run, so `tools/call` returns a task at once.
  server = h.serverWith({ mcp: { quickRunWait: '0s' } });
  token = (await flow(h, MCP, { email: 'bob@example.com', permissions: ['reports:run'], prompt: 'consent' })).tokens.access_token;
}, 60_000);

afterAll(async () => {
  await h?.close();
});

/** Sends one JSON-RPC request to /mcp, and returns the access log line and the JSON-RPC body. */
async function rpc(method: string, params: Record<string, unknown>) {
  const { headers, body } = rpcRequest(method, params, { token });
  const response = await server.fastify.inject({ method: 'POST', url: '/mcp', headers, payload: body });
  const requestId = response.headers['zelkova-request-id'];
  const line = h.lines.find((item) => item['msg'] === 'request' && item['requestId'] === requestId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test reads the JSON-RPC fields that it checks.
  return { line, body: response.json<Record<string, any>>() };
}

describe('the access log of /mcp', () => {
  it('holds the MCP method of each request, and the run ID of tasks/update without its values', async () => {
    const listed = await rpc('tools/list', {});
    expect(listed.line).toMatchObject({ method: 'POST', route: '/mcp', status: 200, accountId: h.bob.id, mcpMethod: 'tools/list' });
    expect(listed.line).not.toHaveProperty('runId');

    // The month is a marker: the access log must not hold the arguments of a tool call.
    const called = await rpc('tools/call', { name: 'monthly-sales-report', arguments: { month: '1987-06' } });
    expect(called.body['result']).toMatchObject({ resultType: 'task' });
    const taskId = called.body['result'].taskId as string;
    expect(called.line).toMatchObject({ status: 200, mcpMethod: 'tools/call' });
    expect(called.line).not.toHaveProperty('runId');

    const updated = await rpc('tasks/update', {
      taskId,
      inputResponses: { wait_00000000000000000000000000: { action: 'accept', content: { answer: 'MARKER-c41e' } } },
    });
    expect(updated.body['result']).toBeDefined();
    expect(updated.line).toMatchObject({ status: 200, accountId: h.bob.id, mcpMethod: 'tasks/update', runId: taskId });

    const text = JSON.stringify([listed.line, called.line, updated.line]);
    expect(text).not.toContain('1987-06');
    expect(text).not.toContain('MARKER-c41e');
    expect(text).not.toContain('wait_');
  });

  it('gives a message and no task to a client without the Tasks extension, with no quick-run wait', async () => {
    const params = { name: 'monthly-sales-report', arguments: { month: '1987-06' } };
    const { headers, body } = rpcRequest('tools/call', params, { token, capabilities: {} });
    const response = await server.fastify.inject({ method: 'POST', url: '/mcp', headers, payload: body });
    const { result } = response.json<{ result: { resultType: string; isError: boolean; content: { text: string }[] } }>();
    expect(result.resultType).not.toBe('task');
    expect(result.isError).toBe(false);
    expect(result.content[0]!.text).toContain('Do not call this tool again');
  });

  it('holds the MCP method of a request that has no valid token', async () => {
    const { headers, body } = rpcRequest('tools/list', {}, { token: null });
    const response = await server.fastify.inject({ method: 'POST', url: '/mcp', headers, payload: body });
    expect(response.statusCode).toBe(401);
    const line = h.lines.find((item) => item['msg'] === 'request' && item['requestId'] === response.headers['zelkova-request-id']);
    expect(line).toMatchObject({ status: 401, mcpMethod: 'tools/list' });
    expect(line).not.toHaveProperty('accountId');
  });
});

describe('mcpCallOf', () => {
  const of = (value: unknown) => mcpCallOf(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));

  it('gives the method, and the run ID only for a tasks/* method with a run ID', () => {
    const runId = 'run_01KB0000000000000000000000';
    expect(of({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: { taskId: runId } } })).toEqual({ mcpMethod: 'tools/call' });
    expect(of({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { taskId: runId } })).toEqual({ mcpMethod: 'tasks/get', runId });
    expect(of({ jsonrpc: '2.0', id: 1, method: 'tasks/cancel', params: { taskId: 'not a run ID' } })).toEqual({ mcpMethod: 'tasks/cancel' });
    expect(of({ jsonrpc: '2.0', id: 1, method: 'tasks/get' })).toEqual({ mcpMethod: 'tasks/get' });
  });

  it('gives nothing for a body that is not one JSON-RPC request with a usual method', () => {
    expect(mcpCallOf(undefined)).toBeUndefined();
    expect(mcpCallOf(Buffer.alloc(0))).toBeUndefined();
    expect(of('{not json')).toBeUndefined();
    expect(of('null')).toBeUndefined();
    expect(of([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).toBeUndefined();
    expect(of({ jsonrpc: '2.0', id: 1, method: 42 })).toBeUndefined();
    expect(of({ jsonrpc: '2.0', id: 1, method: 'tools/call with a secret value' })).toBeUndefined();
    expect(of({ jsonrpc: '2.0', id: 1, method: 'x'.repeat(65) })).toBeUndefined();
  });
});
