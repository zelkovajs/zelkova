// #region types
import type { ErrorCode, RunPage, RunStatus, RunView } from '@zelkovajs/core/contracts';

// A small client for a program that calls workflows through the HTTP API of Zelkova.
// It runs in Node.js, not in a browser. The response types come from
// `@zelkovajs/core/contracts`, so the client keeps no copy of them.

/** The statuses after which a run does not change. */
export const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];
// #endregion types

/** A response that is not a success. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | undefined,
    readonly requestId: string | null,
    message: string,
  ) {
    super(message);
  }
}

/** The signed-in state of the program: the instance URL and the session cookie. */
export interface Session {
  readonly baseUrl: string;
  cookie: string;
}

// #region sign-in
/**
 * Signs in with an email and a password, and keeps the session cookie. In this version,
 * the session cookie is the only credential of the `/v1` API.
 * @throws {ApiError} `401` for a wrong email or password.
 */
export async function signIn(baseUrl: string, email: string, password: string): Promise<Session> {
  const session: Session = { baseUrl, cookie: '' };
  await request(session, 'POST', '/auth/sign-in/email', { body: { email, password } });
  return session;
}
// #endregion sign-in

/**
 * Accepts an invitation and sets the password. The response starts a session.
 * @throws {ApiError} `404` for an unknown, used or expired invitation.
 */
export async function acceptInvitation(baseUrl: string, token: string, password: string): Promise<Session> {
  const session: Session = { baseUrl, cookie: '' };
  await request(session, 'POST', `/auth/invite/${encodeURIComponent(token)}`, { body: { password } });
  return session;
}

// #region request
/**
 * Sends one request with the session cookie, and returns the JSON body of the response.
 * A write carries the `Origin` header of the instance, because the server refuses a
 * cookie write from a different origin.
 * @throws {ApiError} for each status that is not 2xx.
 */
export async function request<T>(
  session: Session,
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; body: T }> {
  const url = new URL(path, session.baseUrl);
  const headers: Record<string, string> = { ...options.headers, accept: 'application/json' };
  if (session.cookie !== '') headers.cookie = session.cookie;
  if (method !== 'GET') headers.origin = url.origin;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(url, init);
  // The server sends a new cookie when the session extends. Keep the last one.
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
  if (cookies.length > 0) session.cookie = cookies.join('; ');
  const text = await response.text();
  const body: unknown = text === '' ? undefined : JSON.parse(text);
  if (response.ok) return { status: response.status, headers: response.headers, body: body as T };
  // A `/v1` error has the body `{ error: { code, message, requestId } }`. An `/auth` error has `{ code, message }`.
  const outer = (body ?? {}) as { error?: { code?: ErrorCode; message?: string }; code?: ErrorCode; message?: string };
  const inner = outer.error ?? outer;
  throw new ApiError(
    response.status,
    inner.code,
    response.headers.get('zelkova-request-id'),
    inner.message ?? `The request failed with the status ${response.status}.`,
  );
}
// #endregion request

// #region start-run
/**
 * Starts a run of a workflow. The same `idempotencyKey` returns the same run, so a
 * retry after a lost response starts no second run.
 * @returns the run, and `created: false` when the key matched an existing run.
 */
export async function startRun(
  session: Session,
  workflow: string,
  input: unknown,
  idempotencyKey: string,
): Promise<{ run: RunView; created: boolean; location: string | null }> {
  const { status, headers, body } = await request<RunView>(session, 'POST', `/v1/workflows/${encodeURIComponent(workflow)}/runs`, {
    body: { input },
    headers: { 'idempotency-key': idempotencyKey },
  });
  // 202: a new run. 200: the key matched an existing run.
  return { run: body, created: status === 202, location: headers.get('location') };
}
// #endregion start-run

// #region follow-run
/**
 * Follows a run from the status that the client knows. It returns when the run finishes
 * or stops at a wait. Each request waits on the server for up to 30 seconds, and the
 * server answers at once after a change of status.
 */
export async function followRun(session: Session, run: RunView): Promise<RunView> {
  let current = run;
  if (FINISHED.includes(current.status)) return current;
  do {
    const path = `/v1/runs/${encodeURIComponent(current.id)}?wait=30&status=${current.status}`;
    current = (await request<RunView>(session, 'GET', path)).body;
  } while (!FINISHED.includes(current.status) && current.status !== 'waiting');
  return current;
}
// #endregion follow-run

// #region answer
/** Lists the runs that wait for an answer from the signed-in person. */
export async function runsWaitingForMe(session: Session): Promise<RunView[]> {
  return (await request<RunPage>(session, 'GET', '/v1/runs?waiting=mine')).body.items;
}

/**
 * Answers the open wait of a run. The server checks the value against the answer schema.
 * @throws {ApiError} `permission_denied` when the person may not answer, and
 *   `invalid_input` when the value does not match the schema.
 */
export async function answer(session: Session, run: RunView, value: unknown): Promise<RunView> {
  if (run.wait === undefined) throw new Error(`The run ${run.id} does not wait.`);
  const path = `/v1/runs/${encodeURIComponent(run.id)}/answer`;
  return (await request<RunView>(session, 'POST', path, { body: { waitId: run.wait.id, value } })).body;
}
// #endregion answer
