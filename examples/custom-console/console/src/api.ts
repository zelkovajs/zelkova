// #region types
import type { Me, RunStatus, RunView, StartableWorkflow, StartableWorkflowList, Timestamp } from '@zelkovajs/core/contracts';

// The client of the example console. It calls only `/auth` and `/v1` on its own
// origin, with the session cookie that the browser keeps. It stores no token.
// SPECS.md, section "Console", part 2, states the contract.

// `@zelkovajs/core/contracts` exports the response type of each `/v1` route. The
// example imports them, so it keeps no copy. A type-only import adds no code to the bundle.
export type { Me, RunStatus, RunView, StartableWorkflow, StartableWorkflowList };

/** The statuses after which a run does not change. */
export const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];
// #endregion types

/** The body of `GET /auth/invite/<token>`. */
export interface Invitation {
  email: string;
  displayName: string;
  expiresAt: Timestamp;
}

/** A response that is not a success. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

// #region request
/**
 * Sends one request with a JSON body and returns the JSON body of the response.
 * @throws {ApiError} for each status that is not 2xx.
 */
export async function request<T>(path: string, options: { method?: 'GET' | 'POST'; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...options.headers, accept: 'application/json' };
  const init: RequestInit = { method: options.method ?? 'GET', headers, credentials: 'same-origin' };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, init);
  const text = await response.text();
  const body: unknown = text === '' ? undefined : JSON.parse(text);
  if (response.ok) return body as T;
  // A `/v1` error has the body `{ error: { code, message } }`. An `/auth` error has `{ code, message }`.
  const outer = (body ?? {}) as { error?: { code?: string; message?: string }; code?: string; message?: string };
  const inner = outer.error ?? outer;
  throw new ApiError(response.status, inner.code, inner.message ?? `The request failed with the status ${response.status}.`);
}
// #endregion request

// #region return-path
/** The paths that the web server keeps, and the pages before sign-in. A `return` path cannot point at them. */
const NOT_RETURN = ['/v1', '/auth', '/oauth2', '/jwks', '/.well-known', '/mcp', '/healthz', '/readyz', '/sign-in', '/invite', '/enroll'];

/**
 * Returns the `return` value if it is a console path, and `/` otherwise. This rule
 * stops an open redirect.
 */
export function safeReturnPath(value: string | null): string {
  if (value === null || !value.startsWith('/') || value.startsWith('//')) return '/';
  // A backslash or a control character can change how a browser reads the URL.
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || char === '\\') return '/';
  }
  const url = new URL(value, 'http://console.invalid');
  const path = url.pathname;
  if (NOT_RETURN.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return '/';
  return `${path}${url.search}${url.hash}`;
}
// #endregion return-path
