import { describe, expect, it } from 'vitest';

import { ApiError, MAX_RETRY_AFTER_MS, createApiClient, retryAfterMs } from '../../console/src/app/api.js';
import { describeError, inputIssues, isUnauthenticated } from '../../console/src/app/errors.js';

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

/** A fake `fetch` that gives the answers in order and records each request. */
function fakeFetch(answers: Answer[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    const answer = answers.shift();
    if (answer === undefined) throw new TypeError('Failed to fetch');
    const body = answer.body === undefined ? null : JSON.stringify(answer.body);
    return new Response(body, { status: answer.status, headers: answer.headers });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function errorBody(code: string, extra: Record<string, unknown> = {}) {
  return { error: { code, message: `A ${code} error.`, requestId: 'req_01', ...extra } };
}

async function caught(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('The request did not fail.');
}

describe('the API client', () => {
  it('sends JSON with the session cookie of the same origin, and reads the JSON answer', async () => {
    const { fetch, calls } = fakeFetch([{ status: 202, body: { id: 'run_1' } }]);
    const api = createApiClient({ fetch });
    expect(await api.request('/v1/workflows/x/runs', { method: 'POST', body: { input: { a: 1 } } })).toEqual({ id: 'run_1' });
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{"input":{"a":1}}' });
    expect((calls[0]?.init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });

  it('sends the extra headers, and sends them again after a 429', async () => {
    const limited = { status: 429, body: errorBody('rate_limited'), headers: { 'retry-after': '0' } };
    const { fetch, calls } = fakeFetch([limited, { status: 200, body: { id: 'run_1' } }]);
    const api = createApiClient({ fetch, sleep: async () => {} });
    await api.request('/v1/workflows/x/runs', { method: 'POST', body: { input: {} }, headers: { 'Idempotency-Key': 'k1' } });
    expect(calls.map((call) => (call.init.headers as Record<string, string>)['Idempotency-Key'])).toEqual(['k1', 'k1']);
  });

  it('429: waits for Retry-After, sends the request once more, and then reports the error', async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
    };
    const limited = { status: 429, body: errorBody('rate_limited'), headers: { 'retry-after': '3' } };

    const once = fakeFetch([limited, { status: 200, body: { ok: true } }]);
    expect(await createApiClient({ fetch: once.fetch, sleep }).request('/v1/runs')).toEqual({ ok: true });
    expect(slept).toEqual([3_000]);
    expect(once.calls).toHaveLength(2);

    const twice = fakeFetch([limited, limited, { status: 200, body: {} }]);
    const error = await caught(createApiClient({ fetch: twice.fetch, sleep }).request('/v1/runs'));
    expect(error.status).toBe(429);
    expect(twice.calls).toHaveLength(2);
    expect(describeError(error)).toBe('Zelkova received too many requests. Wait a moment and try again.');
  });

  it('reads Retry-After in seconds, with a limit', () => {
    expect(retryAfterMs('2')).toBe(2_000);
    expect(retryAfterMs(null)).toBe(1_000);
    expect(retryAfterMs('soon')).toBe(1_000);
    expect(retryAfterMs('3600')).toBe(MAX_RETRY_AFTER_MS);
  });

  it('403: the message names each permission in details.missing', async () => {
    const { fetch } = fakeFetch([{ status: 403, body: errorBody('permission_denied', { details: { missing: ['reports:run', 'crm:read'] } }) }]);
    const error = await caught(createApiClient({ fetch }).request('/v1/workflows/x/runs', { method: 'POST', body: {} }));
    expect(describeError(error)).toBe('This needs a permission that you do not have: reports:run, crm:read.');
  });

  it('404: the message is the same for a run that does not exist and a run of a different person', async () => {
    const { fetch } = fakeFetch([{ status: 404, body: { error: { code: 'not_found', requestId: 'req_1', runId: 'run_1' } } }]);
    expect(describeError(await caught(createApiClient({ fetch }).request('/v1/runs/run_1')))).toBe('Not found or not yours.');
  });

  it('5xx: the message holds the request ID, from the body or from the header', async () => {
    const { fetch } = fakeFetch([
      { status: 500, body: errorBody('internal') },
      { status: 502, headers: { 'Zelkova-Request-Id': 'req_header' } },
    ]);
    const api = createApiClient({ fetch });
    expect(describeError(await caught(api.request('/v1/runs')))).toBe(
      'Zelkova had a problem. Give this request ID to support: req_01.',
    );
    expect(describeError(await caught(api.request('/v1/runs')))).toContain('req_header');
  });

  it('401: only a 401 of /v1 sends the person to sign-in', async () => {
    const { fetch } = fakeFetch([
      { status: 401, body: errorBody('unauthenticated') },
      { status: 401, body: { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' } },
    ]);
    const api = createApiClient({ fetch });
    expect(isUnauthenticated(await caught(api.request('/v1/me')))).toBe(true);
    const signIn = await caught(api.request('/auth/sign-in/email', { method: 'POST', body: {} }));
    expect(signIn.code).toBe('INVALID_EMAIL_OR_PASSWORD');
    expect(isUnauthenticated(signIn)).toBe(false);
  });

  it('an OAuth error body of /auth gives its error as the code and its description as the message', async () => {
    const { fetch } = fakeFetch([{ status: 401, body: { error: 'invalid_signature', error_description: 'The query changed.' } }]);
    const error = await caught(createApiClient({ fetch }).request('/auth/oauth2/consent', { method: 'POST', body: {} }));
    expect(error.code).toBe('invalid_signature');
    expect(error.message).toBe('The query changed.');
    expect(isUnauthenticated(error)).toBe(false);
  });

  it('400: the issues of invalid_input become lines of text', async () => {
    const issues = [{ path: ['input', 'month'], message: 'Invalid string' }, { path: [], message: 'Too big' }];
    const { fetch } = fakeFetch([{ status: 400, body: errorBody('invalid_input', { details: { issues } }) }]);
    const error = await caught(createApiClient({ fetch }).request('/v1/workflows/x/runs', { method: 'POST', body: {} }));
    expect(inputIssues(error)).toEqual(['input.month: Invalid string', 'Too big']);
  });

  it('a request without an answer becomes status 0 with the network message', async () => {
    const { fetch } = fakeFetch([]);
    const error = await caught(createApiClient({ fetch }).request('/v1/me'));
    expect(error.status).toBe(0);
    expect(describeError(error)).toBe('The console cannot reach Zelkova. Check the connection and try again.');
  });
});
