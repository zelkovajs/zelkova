import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext } from '@zelkovajs/adapter-kit/contracts';
import { defineAdapters } from '@zelkovajs/core/contracts';

import { HttpApiAdapter } from '../src/index.js';
import type { HttpConfig, HttpOperations } from '../src/index.js';

import { FakeApi } from './support/fake-api.js';
import { CLIENT, FakeOAuth } from './support/fake-oauth.js';

// #region http-oauth
// A reviewed request to the YouTube Analytics API. The API accepts only an OAuth
// access token of the channel owner. The token endpoint is fixed in the code. The
// secret `connection.youtube` holds the client ID, the client secret and the refresh
// token from `zelkova-http login`.
const youtubeAnalytics = {
  channelReport: {
    method: 'GET',
    path: '/v2/reports',
    input: z.object({ startDate: z.string(), endDate: z.string(), metrics: z.string() }),
    query: ['startDate', 'endDate', 'metrics'],
    fixedQuery: { ids: 'channel==MINE' },
    effect: 'read',
  },
} satisfies HttpOperations;

const adapters = {
  youtube: HttpApiAdapter.configure({
    baseUrl: 'https://youtubeanalytics.googleapis.com',
    credentials: 'youtube',
    oauth: { tokenUrl: 'https://oauth2.googleapis.com/token' },
    operations: youtubeAnalytics,
  }),
};
// #endregion http-oauth

const operations = {
  ...youtubeAnalytics,
  customerById: { method: 'GET', path: '/customers/:id', input: z.object({ id: z.string() }), effect: 'read' },
  addCustomer: { method: 'POST', path: '/customers', input: z.object({ name: z.string(), email: z.string() }), body: ['name', 'email'], effect: 'write' },
} satisfies HttpOperations;

const api = new FakeApi();
const oauth = new FakeOAuth();
const config = (extra: Partial<HttpConfig> = {}): HttpConfig => ({
  baseUrl: `${api.baseUrl}/api`,
  credentials: 'crm',
  oauth: { tokenUrl: oauth.tokenUrl },
  operations,
  ...extra,
});
const context = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({ signal, idempotencyKey: 'run-1:step-2:call-3' });

const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ZelkovaError);
  return error as ZelkovaError;
};

/** The adapter with the OAuth secret of the fake, after `open`. */
const opened = async (secret: string = oauth.secret(), extra: Partial<HttpConfig> = {}): Promise<HttpApiAdapter> => {
  const adapter = new HttpApiAdapter(config(extra));
  await adapter.open(secret);
  return adapter;
};

/** The secrets that no error may hold. */
const secrets = (): string[] => [CLIENT.clientSecret, ...oauth.refreshTokens, 'fake-refresh-token-9e2b', ...oauth.accessTokens];

/** Fails if the message, the details or the printed error holds a secret. */
const expectNoSecret = (error: ZelkovaError): void => {
  const text = `${error.message} ${JSON.stringify(error.details)} ${inspect(error, { depth: 10 })}`;
  for (const secret of secrets()) expect(text).not.toContain(secret);
};

beforeAll(async () => {
  await api.listen();
  await oauth.listen();
});

afterAll(async () => {
  await api.close();
  await oauth.close();
});

beforeEach(() => {
  api.requests.length = 0;
  // The fake API accepts the access token that the token endpoint sent last.
  api.accept = (authorization) => oauth.lastAccessToken !== undefined && authorization === `Bearer ${oauth.lastAccessToken}`;
  oauth.refreshes = 0;
  oauth.expiresIn = 3600;
  oauth.delayMs = 0;
  oauth.failWith = null;
  oauth.rotate = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HttpApiAdapter with oauth', () => {
  it('is a database adapter that the application module accepts', () => {
    const registry = defineAdapters(adapters);
    expect(registry.get('youtube')).toEqual({ name: 'youtube', kind: 'database', system: 'http', secret: 'connection.youtube' });
  });

  it('runs the example operation with an access token from the refresh token', async () => {
    const youtube = await opened(oauth.secret(), { baseUrl: api.baseUrl, operations: youtubeAnalytics });
    await youtube.execute('channelReport', { startDate: '2026-11-01', endDate: '2026-11-30', metrics: 'views' }, context());
    const request = api.requests.at(-1)!;
    expect(request.url).toBe('/v2/reports?ids=channel%3D%3DMINE&startDate=2026-11-01&endDate=2026-11-30&metrics=views');
    expect(request.headers.authorization).toBe(`Bearer ${oauth.lastAccessToken}`);
    expect(oauth.refreshes).toBe(1);
  });

  it('sends no request in open', async () => {
    await opened();
    expect(oauth.refreshes).toBe(0);
    expect(api.requests).toEqual([]);
  });

  it('keeps the access token until shortly before its expiry, and then gets a new one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-04T00:00:00Z').getTime();
    vi.setSystemTime(start);
    const adapter = await opened();
    await adapter.execute('customerById', { id: 'c1' }, context());
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(oauth.refreshes).toBe(1);
    const first = oauth.lastAccessToken;

    // 3600s of life, less a margin of 60s.
    vi.setSystemTime(start + 3_539_000);
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(oauth.refreshes).toBe(1);
    vi.setSystemTime(start + 3_541_000);
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(oauth.refreshes).toBe(2);
    expect(oauth.lastAccessToken).not.toBe(first);
    expect(api.requests.at(-1)!.headers.authorization).toBe(`Bearer ${oauth.lastAccessToken}`);
  });

  it('keeps a token with a short life for half of its life', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-04T00:00:00Z').getTime();
    vi.setSystemTime(start);
    oauth.expiresIn = 60;
    const adapter = await opened();
    await adapter.execute('customerById', { id: 'c1' }, context());
    vi.setSystemTime(start + 29_000);
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(oauth.refreshes).toBe(1);
    vi.setSystemTime(start + 31_000);
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(oauth.refreshes).toBe(2);
  });

  it('shares one refresh between concurrent calls', async () => {
    oauth.delayMs = 100;
    const adapter = await opened();
    const results = await Promise.all(Array.from({ length: 5 }, () => adapter.execute('customerById', { id: 'c1' }, context())));
    expect(results).toHaveLength(5);
    expect(oauth.refreshes).toBe(1);
    expect(new Set(api.requests.map((request) => request.headers.authorization))).toEqual(new Set([`Bearer ${oauth.lastAccessToken}`]));
  });

  it('fails with credential_rejected when the token endpoint refuses the refresh token, and calls no API', async () => {
    const adapter = await opened(oauth.secret('revoked-refresh-token'));
    const error = await failure(adapter.execute('customerById', { id: 'c1' }, context()));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toEqual({ status: 400, reason: 'credential_rejected', error: 'invalid_grant' });
    expect(error.message).toContain('refused the refresh token');
    expect(error.message).not.toContain('revoked-refresh-token');
    expect(api.requests).toEqual([]);
  });

  it('fails with credential_rejected when the token endpoint refuses the client', async () => {
    const adapter = await opened(JSON.stringify({ clientId: CLIENT.clientId, clientSecret: 'wrong-client-secret', refreshToken: oauth.refreshToken }));
    const error = await failure(adapter.execute('customerById', { id: 'c1' }, context()));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toEqual({ status: 401, reason: 'credential_rejected', error: 'invalid_client' });
    expect(error.message).not.toContain('wrong-client-secret');
  });

  it('tries the refresh again at the next call after a failure', async () => {
    oauth.failWith = { status: 503, body: { error: 'temporarily_unavailable' } };
    const adapter = await opened();
    const error = await failure(adapter.execute('customerById', { id: 'c1' }, context()));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toEqual({ status: 503, reason: 'server_error' });
    oauth.failWith = null;
    await expect(adapter.execute('customerById', { id: 'c1' }, context())).resolves.toBeDefined();
    expect(oauth.refreshes).toBe(2);
  });

  it('maps the other replies of the token endpoint', async () => {
    const adapter = await opened();
    oauth.failWith = { status: 429, body: {}, headers: { 'retry-after': '5' } };
    expect((await failure(adapter.execute('customerById', { id: 'c1' }, context()))).details).toEqual({ status: 429, retryAfter: '5s' });
    oauth.failWith = { status: 200, body: { token_type: 'Bearer' } };
    expect((await failure(adapter.execute('customerById', { id: 'c1' }, context()))).details).toEqual({ status: 200, reason: 'bad_token_reply' });
    oauth.failWith = { status: 200, body: { access_token: 'abc', token_type: 'mac' } };
    expect((await failure(adapter.execute('customerById', { id: 'c1' }, context()))).details).toEqual({ status: 200, reason: 'bad_token_reply' });
    oauth.failWith = { status: 302, body: {}, headers: { location: 'http://evil.example/steal' } };
    expect((await failure(adapter.execute('customerById', { id: 'c1' }, context()))).details).toEqual({ status: 302, reason: 'redirect_refused' });
  });

  it('maps an unreachable token endpoint and a slow token endpoint', async () => {
    const closed = await closedPort();
    const offline = await opened(oauth.secret(), { oauth: { tokenUrl: `http://127.0.0.1:${closed}/token` } });
    const unreachable = await failure(offline.execute('customerById', { id: 'c1' }, context()));
    expect(unreachable.code).toBe('source_unavailable');
    expect(unreachable.details).toEqual({ reason: 'unreachable' });

    oauth.delayMs = 1_000;
    const slow = await opened(oauth.secret(), { timeout: '100ms' });
    const timeout = await failure(slow.execute('customerById', { id: 'c1' }, context()));
    expect(timeout.code).toBe('timeout');
  });

  it('gets a new token once and sends the request once again when the API rejects a cached token', async () => {
    const adapter = await opened();
    await adapter.execute('customerById', { id: 'c1' }, context());
    // The provider revokes the token before its expiry.
    oauth.accessTokens.push('revoked-in-the-fake');
    api.requests.length = 0;
    await expect(adapter.execute('addCustomer', { name: 'Bo', email: 'bo@example.com' }, context())).resolves.toMatchObject({ name: 'Bo' });
    expect(oauth.refreshes).toBe(2);
    expect(api.requests).toHaveLength(2);
    expect(api.requests[1]!.headers.authorization).toBe(`Bearer ${oauth.lastAccessToken}`);
    expect(api.requests[1]!.headers['idempotency-key']).toBe('run-1:step-2:call-3');
  });

  it('does not repeat the request when the API rejects a new token', async () => {
    api.accept = () => false;
    const adapter = await opened();
    const error = await failure(adapter.execute('customerById', { id: 'c1' }, context()));
    expect(error.details).toEqual({ operation: 'customerById', status: 401, reason: 'credential_rejected' });
    expect(oauth.refreshes).toBe(1);
    expect(api.requests).toHaveLength(1);

    // With a cached token, the adapter tries once more, and then stops.
    api.requests.length = 0;
    const again = await failure(adapter.execute('customerById', { id: 'c1' }, context()));
    expect(again.details).toMatchObject({ status: 401, reason: 'credential_rejected' });
    expect(oauth.refreshes).toBe(2);
    expect(api.requests).toHaveLength(2);
  });

  it('uses a new refresh token from the token endpoint for the next refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-04T00:00:00Z').getTime();
    vi.setSystemTime(start);
    oauth.rotate = true;
    const adapter = await opened();
    await adapter.execute('customerById', { id: 'c1' }, context());
    vi.setSystemTime(start + 3_600_000);
    await expect(adapter.execute('customerById', { id: 'c1' }, context())).resolves.toBeDefined();
    expect(oauth.refreshes).toBe(2);
    oauth.refreshTokens.clear();
    oauth.refreshTokens.add('fake-refresh-token-9e2b');
  });

  it('stops the wait of an aborted call, and the shared refresh continues for the others', async () => {
    oauth.delayMs = 200;
    const adapter = await opened();
    const controller = new AbortController();
    const aborted = adapter.execute('customerById', { id: 'c1' }, context(controller.signal));
    const other = adapter.execute('customerById', { id: 'c1' }, context());
    setTimeout(() => controller.abort(), 20);
    expect((await failure(aborted)).code).toBe('cancelled');
    await expect(other).resolves.toBeDefined();
    expect(oauth.refreshes).toBe(1);
  });

  it('forgets the token at close', async () => {
    const adapter = await opened();
    await adapter.execute('customerById', { id: 'c1' }, context());
    await adapter.close();
    expect((await failure(adapter.execute('customerById', { id: 'c1' }, context()))).code).toBe('internal');
    await adapter.open(oauth.secret());
    await adapter.execute('customerById', { id: 'c1' }, context());
    expect(oauth.refreshes).toBe(2);
  });

  it('puts no access token, no client secret and no refresh token in an error', async () => {
    const errors: ZelkovaError[] = [];
    errors.push(await failure((await opened(oauth.secret('unknown-refresh-token'))).execute('customerById', { id: 'c1' }, context())));
    const adapter = await opened();
    await adapter.execute('customerById', { id: 'c1' }, context());
    api.accept = () => false;
    errors.push(await failure(adapter.execute('customerById', { id: 'c1' }, context())));
    oauth.failWith = { status: 500, body: { error: 'server_error', error_description: `secret ${CLIENT.clientSecret}` } };
    errors.push(await failure((await opened()).execute('customerById', { id: 'c1' }, context())));
    // An error text that is not a code of RFC 6749 can hold a secret, so the adapter does not quote it.
    oauth.failWith = { status: 400, body: { error: `bad ${oauth.refreshToken}` } };
    errors.push(await failure((await opened()).execute('customerById', { id: 'c1' }, context())));
    const closed = await closedPort();
    errors.push(await failure((await opened(oauth.secret(), { oauth: { tokenUrl: `http://127.0.0.1:${closed}/token` } })).execute('customerById', { id: 'c1' }, context())));
    expect(errors.map((error) => error.code)).toEqual(['source_unavailable', 'source_unavailable', 'source_unavailable', 'source_unavailable', 'source_unavailable']);
    errors.forEach(expectNoSecret);
  });
});

describe('the credential of an adapter with oauth', () => {
  it('refuses a credential that is not the OAuth form, and quotes no part of it', async () => {
    const bad = [
      '',
      'a-bearer-token',
      '{not json',
      '"text"',
      JSON.stringify({ header: 'x-key', value: 'v' }),
      JSON.stringify({ clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret }),
      JSON.stringify({ clientId: CLIENT.clientId, clientSecret: '', refreshToken: 'r-secret-77' }),
      JSON.stringify({ clientId: 1, clientSecret: CLIENT.clientSecret, refreshToken: 'r-secret-77' }),
    ];
    for (const credential of bad) {
      const error = await failure(new HttpApiAdapter(config()).open(credential));
      expect(error.code, credential).toBe('source_unavailable');
      expect(error.details).toEqual({ reason: 'credential_invalid' });
      for (const secret of [CLIENT.clientSecret, 'r-secret-77', 'a-bearer-token']) expect(error.message).not.toContain(secret);
    }
  });

  it('refuses the OAuth form without oauth in the configuration', async () => {
    const error = await failure(new HttpApiAdapter(config({ oauth: undefined })).open(oauth.secret()));
    expect(error.details).toEqual({ reason: 'credential_invalid' });
    expect(error.message).toContain('"oauth"');
    expectNoSecret(error);
  });

  it('keeps the header form with an extra OAuth key without oauth in the configuration', async () => {
    api.accept = (authorization) => authorization === 'Key abc';
    const adapter = new HttpApiAdapter(config({ oauth: undefined }));
    await adapter.open(JSON.stringify({ header: 'Authorization', value: 'Key abc', clientId: 'tenant-1' }));
    await expect(adapter.execute('customerById', { id: 'c1' }, context())).resolves.toBeDefined();
  });

  it('sends no credential without a secret', async () => {
    const adapter = new HttpApiAdapter(config({ credentials: undefined }));
    await adapter.open(null);
    await failure(adapter.execute('customerById', { id: 'c1' }, context()));
    expect(oauth.refreshes).toBe(0);
    expect(api.requests.at(-1)!.headers.authorization).toBeUndefined();
  });

  it('refuses a token URL that is not valid at startup', () => {
    for (const tokenUrl of ['', 'not a url', 'ftp://auth.example.com/token', 'https://u:p@auth.example.com/token', 'https://auth.example.com/token#x']) {
      expect(() => new HttpApiAdapter(config({ oauth: { tokenUrl } })), tokenUrl).toThrow(ZelkovaError);
    }
    expect(() => new HttpApiAdapter(config({ oauth: {} as never }))).toThrow(ZelkovaError);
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
