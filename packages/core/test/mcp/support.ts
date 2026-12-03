import { expect } from 'vitest';

import { MCP_PROTOCOL_VERSION, TASKS_EXTENSION } from '../../src/mcp/index.js';

// The helpers that the MCP tests share. Each test file starts its own instance.

/** The password of each person in the MCP tests. */
export const PASSWORD = 'correct horse battery';

/** Accepts an invitation on the instance at `url`, so that the person can sign in with `PASSWORD`. */
export async function acceptInvite(url: string, inviteUrl: string): Promise<void> {
  const accepted = await fetch(`${url}/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`, {
    method: 'POST',
    headers: { origin: url, 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(accepted.status).toBe(200);
}

export interface RpcOptions {
  /** The bearer token. `null` sends no `Authorization` header. */
  token: string | null;
  version?: string;
  capabilities?: Record<string, unknown>;
}

/** The parsed response of one JSON-RPC request. */
export interface RpcResponse {
  status: number;
  headers: Headers;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the JSON-RPC fields that it checks.
  body: Record<string, any>;
}

let nextId = 1;

/**
 * The headers and the body of one JSON-RPC request, with the headers and the `_meta`
 * envelope of 2026-07-28. The `Mcp-Name` header mirrors `params.name` or `params.taskId`.
 */
export function rpcRequest(method: string, params: Record<string, unknown>, options: RpcOptions): { headers: Record<string, string>; body: string } {
  const version = options.version ?? MCP_PROTOCOL_VERSION;
  const name = typeof params['name'] === 'string' ? params['name'] : typeof params['taskId'] === 'string' ? params['taskId'] : undefined;
  return {
    headers: {
      ...(options.token !== null ? { authorization: `Bearer ${options.token}` } : {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': version,
      'mcp-method': method,
      ...(name !== undefined ? { 'mcp-name': name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '0.0.0' },
          'io.modelcontextprotocol/clientCapabilities': options.capabilities ?? { extensions: { [TASKS_EXTENSION]: {} } },
        },
      },
    }),
  };
}

/** Sends one JSON-RPC request to `<url>/mcp`. `rpcRequest` makes the headers and the body. */
export async function mcpRpc(url: string, method: string, params: Record<string, unknown>, options: RpcOptions): Promise<RpcResponse> {
  const { headers, body } = rpcRequest(method, params, options);
  const response = await fetch(`${url}/mcp`, { method: 'POST', headers, body });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text === '' ? {} : (JSON.parse(text) as RpcResponse['body']) };
}
