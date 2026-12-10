import { expect } from 'vitest';

// The HTTP helpers of the MCP scenario test. The test calls the instance as Claude Code
// and the console do: JSON-RPC on `/mcp` with a bearer token, and `/v1` with a session.

/** The password of each person in the scenario. */
export const PASSWORD = 'correct horse battery';

/** The MCP protocol version that the instance serves. */
const MCP_PROTOCOL_VERSION = '2026-07-28';

/** The MCP Tasks extension. The instance refuses a tool call from a client without it. */
const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/** A console session of one person: the session cookie on the instance at `url`. */
export interface Session {
  url: string;
  cookie: string;
}

/** The response of one HTTP request. */
export interface HttpResponse {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the fields that it checks.
  body: any;
}

/**
 * Sends one request with the session cookie. A write carries the `Origin` header,
 * because the instance refuses a cookie write from a different origin.
 */
export async function send(session: Session, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<HttpResponse> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (session.cookie !== '') headers['cookie'] = session.cookie;
  if (method !== 'GET') headers['origin'] = session.url;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${session.url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
  if (cookies.length > 0) session.cookie = cookies.join('; ');
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

/** Accepts an invitation with `PASSWORD`. The response starts a session of the person. */
export async function acceptInvite(url: string, inviteUrl: string): Promise<Session> {
  const session: Session = { url, cookie: '' };
  const token = inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
  const accepted = await send(session, 'POST', `/auth/invite/${token}`, { password: PASSWORD });
  expect(accepted.status).toBe(200);
  return session;
}

let nextId = 1;

/**
 * Sends one JSON-RPC request to `<url>/mcp` with a bearer token, with the headers and
 * the `_meta` envelope that Claude Code sends. Returns the HTTP status and the body.
 */
export async function mcp(url: string, token: string, method: string, params: Record<string, unknown>): Promise<HttpResponse> {
  const name = typeof params['name'] === 'string' ? params['name'] : typeof params['taskId'] === 'string' ? params['taskId'] : undefined;
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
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
          'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'scenario-test', version: '0.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {}, url: {} } },
        },
      },
    }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}
