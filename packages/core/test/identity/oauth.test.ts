import { createHash, randomBytes } from 'node:crypto';

import { betterAuth } from 'better-auth';
import { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import { createLogger, loggerContribution } from '../../src/logger/index.js';
import { envMasterKeyProvider, findPendingMigrations, migrate } from '../../src/store/index.js';
import type { Database, StoreContribution } from '../../src/store/index.js';
import { newPglite, pgliteConnection } from '../../src/testing/pglite.js';
import { noCrypto } from '../store/support/harness.js';

import { betterAuthOptions } from '../../src/identity/engine/better-auth.js';
import { OAUTH_DISABLED_PATHS, OAUTH_TABLES, snakeCase } from '../../src/identity/engine/oauth.js';
import { AUTH_SECRET, identityContribution, resolveIdentitySettings } from '../../src/identity/index.js';
import type { ClientMetadataFetch } from '../../src/identity/index.js';
import { createSignInLimit } from '../../src/identity/sign-in-limit.js';
import { getAuthTables } from 'better-auth/db';
import { PUBLIC_URL, cookiesOf, newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness } from './support/harness.js';

const PASSWORD = 'correct horse battery';
const ISSUER = `${PUBLIC_URL}/auth`;
const MCP = `${PUBLIC_URL}/mcp`;
const API = `${PUBLIC_URL}/v1`;
const CLIENT_ID = 'https://clients.zelkova.test/claude.json';
const REDIRECT_URI = 'http://127.0.0.1:43117/callback';
const OAUTH_MIGRATION = '202612030250_identity_oauth-tables';

/** The Client ID Metadata Documents that the in-process transport serves. */
const DOCUMENTS: Record<string, unknown> = {
  [CLIENT_ID]: {
    client_id: CLIENT_ID,
    client_name: 'Test MCP client',
    redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  },
};

/** The transport of SPECS.md, section Testing module: a `.test` host in process, and no other host. */
const testTransport: ClientMetadataFetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const document = url.hostname.endsWith('.test') ? DOCUMENTS[url.href] : undefined;
  if (url.hostname.endsWith('.test')) {
    return document === undefined
      ? new Response('not found', { status: 404 })
      : Response.json(document, { headers: { 'cache-control': 'max-age=60' } });
  }
  throw new Error(`The test transport refuses ${url.host}.`);
};

let harness: IdentityHarness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function open(): Promise<IdentityHarness> {
  harness = await newIdentityHarness({ clientMetadataFetch: testTransport });
  return harness;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string): Promise<any[]> {
  return (await h.pg.query(query)).rows;
}

async function activeAlice(h: IdentityHarness): Promise<void> {
  const { inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const response = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
  expect(response.status).toBe(200);
}

/** A request of the OAuth client itself. A client sends no `Origin` header and no cookie. */
async function clientRequest(h: IdentityHarness, method: 'GET' | 'POST', path: string, form?: Record<string, string>): Promise<Response> {
  return h.identity.httpHandler(
    new Request(`${PUBLIC_URL}${path}`, {
      method,
      ...(form !== undefined
        ? { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }
        : {}),
    }),
  );
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authorizePath(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, value);
  return `/auth/oauth2/authorize?${query.toString()}`;
}

function locationOf(response: Response): URL {
  const location = response.headers.get('location');
  expect(location, `status ${response.status}`).not.toBeNull();
  return new URL(location ?? '', PUBLIC_URL);
}

/** The payload of a JWT, without a check of its signature. */
function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

interface Flow {
  verifier: string;
  code: string;
  tokens: { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
  responses: Response[];
}

/**
 * The authorization code flow with PKCE through HTTP: the authorization request, the
 * sign-in with `oauth_query`, the consent and the token request. Alice exists.
 */
async function flow(h: IdentityHarness, resource: string): Promise<Flow> {
  const responses: Response[] = [];
  const { verifier, challenge } = pkce();
  const authorized = await clientRequest(
    h,
    'GET',
    authorizePath({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: 'zelkova offline_access',
      state: 'state-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
    }),
  );
  responses.push(authorized);
  // A person with no session goes to the sign-in page with the signed query.
  const signInPage = locationOf(authorized);
  expect(signInPage.pathname).toBe('/sign-in');
  expect(signInPage.searchParams.get('sig')).toBeTruthy();

  const signedIn = await send(h.identity, 'POST', '/auth/sign-in/email', {
    body: { email: 'alice@example.com', password: PASSWORD, oauth_query: signInPage.search.slice(1) },
  });
  responses.push(signedIn);
  expect(signedIn.status).toBe(200);
  const cookie = cookiesOf(signedIn);
  const next = (await signedIn.clone().json()) as { redirect: boolean; url: string };
  expect(next.redirect).toBe(true);
  // A signed-in person goes to the consent page with the same kind of query.
  const consentPage = new URL(next.url, PUBLIC_URL);
  expect(consentPage.pathname).toBe('/consent');
  expect(consentPage.searchParams.get('client_id')).toBe(CLIENT_ID);
  expect(consentPage.searchParams.get('scope')).toBe('zelkova offline_access');
  expect(consentPage.searchParams.getAll('resource')).toEqual([resource]);

  const consented = await send(h.identity, 'POST', '/auth/oauth2/consent', {
    cookie,
    body: { accept: true, oauth_query: consentPage.search.slice(1) },
  });
  responses.push(consented);
  expect(consented.status).toBe(200);
  const back = new URL(((await consented.clone().json()) as { url: string }).url);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT_URI);
  expect(back.searchParams.get('state')).toBe('state-1');
  expect(back.searchParams.get('iss')).toBe(ISSUER);
  const code = back.searchParams.get('code') ?? '';
  expect(code).not.toBe('');

  const token = await clientRequest(h, 'POST', '/auth/oauth2/token', {
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: CLIENT_ID,
    code_verifier: verifier,
    resource,
  });
  responses.push(token);
  expect(token.status).toBe(200);
  const tokens = (await token.clone().json()) as Flow['tokens'];
  return { verifier, code, tokens, responses };
}

describe('the OAuth authorization server', () => {
  it('serves the authorization server metadata for the issuer <publicUrl>/auth, with CIMD and without registration', async () => {
    const h = await open();
    const response = await clientRequest(h, 'GET', '/.well-known/oauth-authorization-server/auth');
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      jwks_uri: `${ISSUER}/jwks`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
    });
    expect(metadata['registration_endpoint']).toBeUndefined();
    expect(metadata['token_endpoint_auth_methods_supported']).toContain('none');
    expect(metadata['scopes_supported']).toEqual(['zelkova', 'offline_access']);
    expect(metadata['grant_types_supported']).not.toContain('client_credentials');
  });

  it('serves the protected resource metadata of /mcp with the authorization server and the resource <publicUrl>/mcp', async () => {
    const h = await open();
    const response = await clientRequest(h, 'GET', '/.well-known/oauth-protected-resource/mcp');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resource: MCP, authorization_servers: [ISSUER] });
  });

  it('serves the public signing keys at /auth/jwks', async () => {
    const h = await open();
    await activeAlice(h);
    const { tokens } = await flow(h, MCP);
    const response = await clientRequest(h, 'GET', '/auth/jwks');
    expect(response.status).toBe(200);
    const { keys } = (await response.json()) as { keys: { kid: string; d?: string }[] };
    const header = JSON.parse(Buffer.from(tokens.access_token.split('.')[0] ?? '', 'base64url').toString('utf8')) as { kid: string };
    expect(keys.map((k) => k.kid)).toContain(header.kid);
    // The response holds no private key.
    for (const key of keys) expect(key.d).toBeUndefined();
  });

  it('does the authorization code flow with PKCE and a CIMD client, and gives a JWT for the MCP resource and a refresh token', async () => {
    const h = await open();
    await activeAlice(h);
    const { tokens } = await flow(h, MCP);
    expect(tokens.token_type.toLowerCase()).toBe('bearer');
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toBe('zelkova offline_access');
    expect(tokens.refresh_token).toBeTruthy();
    const claims = claimsOf(tokens.access_token);
    expect(claims['aud']).toBe(MCP);
    expect(claims['iss']).toBe(ISSUER);
    expect(claims['azp']).toBe(CLIENT_ID);
    expect(typeof claims['sub']).toBe('string');
    expect(Number(claims['exp']) - Number(claims['iat'])).toBe(3600);

    // The client row came from the metadata document.
    const [client] = await rows(h, 'select client_id, name, client_discovery_id, id from auth_oauth_clients');
    expect(client).toMatchObject({ client_id: CLIENT_ID, name: 'Test MCP client' });
    expect(client.id.startsWith('ocl_')).toBe(true);
  });

  it('gives a token with the audience <publicUrl>/v1 when the client asks for the API resource', async () => {
    const h = await open();
    await activeAlice(h);
    const { tokens } = await flow(h, API);
    expect(claimsOf(tokens.access_token)['aud']).toBe(API);
  });

  it('takes the token lifetimes from identity.oauth.accessTokenTtl and identity.oauth.refreshTokenTtl', async () => {
    harness = await newIdentityHarness({
      clientMetadataFetch: testTransport,
      settings: { oauth: { accessTokenTtl: '10m', refreshTokenTtl: '2d' } },
    });
    const h = harness;
    await activeAlice(h);
    const { tokens } = await flow(h, MCP);
    expect(tokens.expires_in).toBe(600);
    const [refresh] = await rows(h, 'select extract(epoch from expires_at - created_at)::int as seconds from auth_oauth_refresh_tokens');
    expect(refresh.seconds).toBe(2 * 24 * 3600);
  });

  it('accepts a refresh token once: the use gives new tokens, and a second use fails', async () => {
    const h = await open();
    await activeAlice(h);
    const { tokens } = await flow(h, MCP);
    const refresh = (token: string): Promise<Response> =>
      clientRequest(h, 'POST', '/auth/oauth2/token', { grant_type: 'refresh_token', refresh_token: token, client_id: CLIENT_ID, resource: MCP });

    const first = await refresh(tokens.refresh_token);
    expect(first.status).toBe(200);
    const rotated = (await first.json()) as Flow['tokens'];
    expect(rotated.refresh_token).toBeTruthy();
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    expect(claimsOf(rotated.access_token)['aud']).toBe(MCP);

    const second = await refresh(tokens.refresh_token);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('refuses a token request with a wrong code_verifier', async () => {
    const h = await open();
    await activeAlice(h);
    const { verifier, challenge } = pkce();
    expect(verifier).not.toBe('');
    const authorized = await clientRequest(
      h,
      'GET',
      authorizePath({
        response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'zelkova', state: 's',
        code_challenge: challenge, code_challenge_method: 'S256', resource: MCP,
      }),
    );
    const signInPage = locationOf(authorized);
    const signedIn = await send(h.identity, 'POST', '/auth/sign-in/email', {
      body: { email: 'alice@example.com', password: PASSWORD, oauth_query: signInPage.search.slice(1) },
    });
    const consentPage = new URL(((await signedIn.json()) as { url: string }).url, PUBLIC_URL);
    const consented = await send(h.identity, 'POST', '/auth/oauth2/consent', {
      cookie: cookiesOf(signedIn),
      body: { accept: true, oauth_query: consentPage.search.slice(1) },
    });
    const code = new URL(((await consented.json()) as { url: string }).url).searchParams.get('code') ?? '';
    const token = await clientRequest(h, 'POST', '/auth/oauth2/token', {
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: CLIENT_ID,
      code_verifier: pkce().verifier, resource: MCP,
    });
    expect(token.status).toBe(400);
    expect(await token.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('refuses an authorization request without PKCE, with the method plain, or with another scope', async () => {
    const h = await open();
    await activeAlice(h);
    const { challenge } = pkce();
    const base = {
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's', scope: 'zelkova',
      code_challenge: challenge, code_challenge_method: 'S256', resource: MCP,
    };
    for (const [name, params] of [
      ['no PKCE', { ...base, code_challenge: undefined, code_challenge_method: undefined }],
      ['the method plain', { ...base, code_challenge: 'a'.repeat(43), code_challenge_method: 'plain' }],
      ['the scope openid', { ...base, scope: 'zelkova openid' }],
      ['a permission as a scope', { ...base, scope: 'workflow:report:start' }],
    ] as const) {
      const response = await clientRequest(h, 'GET', authorizePath(params));
      const location = locationOf(response);
      expect(location.searchParams.get('error'), name).toMatch(/^invalid_/);
      expect(location.searchParams.get('code'), name).toBeNull();
      expect(location.pathname, name).not.toBe('/sign-in');
    }
  });

  it('refuses a client ID on http://localhost and an unregistered redirect URI, and sends neither back to the client', async () => {
    const h = await open();
    const { challenge } = pkce();
    const base = {
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's', scope: 'zelkova',
      code_challenge: challenge, code_challenge_method: 'S256', resource: MCP,
    };
    const localhost = locationOf(await clientRequest(h, 'GET', authorizePath({ ...base, client_id: 'http://localhost:8080/client.json' })));
    expect(`${localhost.origin}${localhost.pathname}`).toBe(`${ISSUER}/error`);
    expect(localhost.searchParams.get('error')).toBe('invalid_client');

    const redirect = locationOf(await clientRequest(h, 'GET', authorizePath({ ...base, redirect_uri: 'https://evil.example/callback' })));
    expect(`${redirect.origin}${redirect.pathname}`).toBe(`${ISSUER}/error`);

    // The error page of Better Auth answers.
    const page = await clientRequest(h, 'GET', `${localhost.pathname}${localhost.search}`);
    expect(page.status).toBe(200);
  });

  it('refuses dynamic client registration', async () => {
    const h = await open();
    const response = await clientRequest(h, 'POST', '/auth/oauth2/register');
    expect(response.status).toBe(404);
    const json = await h.identity.httpHandler(
      new Request(`${PUBLIC_URL}/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Eve', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
      }),
    );
    expect(json.status).toBe(404);
    expect(await rows(h, 'select id from auth_oauth_clients')).toEqual([]);
  });

  it('refuses the client management endpoints to a signed-in person, also in Better Auth itself', async () => {
    const h = await open();
    await activeAlice(h);
    const signedIn = await send(h.identity, 'POST', '/auth/sign-in/email', { body: { email: 'alice@example.com', password: PASSWORD } });
    const cookie = cookiesOf(signedIn);
    const body = { client_name: 'Eve', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' };
    for (const path of ['/auth/oauth2/create-client', '/auth/oauth2/update-client', '/auth/oauth2/delete-consent']) {
      const response = await send(h.identity, 'POST', path, { cookie, body });
      expect(response.status, path).toBe(404);
    }
    for (const path of ['/auth/oauth2/get-clients', '/auth/oauth2/get-consents', '/auth/token']) {
      const response = await send(h.identity, 'GET', path, { cookie });
      expect(response.status, path).toBe(404);
    }

    // Without the path filter of the handler, Better Auth itself refuses the endpoint.
    const secret = await h.store.secrets.use(AUTH_SECRET);
    const deps = {
      store: h.store,
      logger: h.logger,
      clock: stepClock(),
      ids: () => {
        throw new Error('unused');
      },
      settings: resolveIdentitySettings({ publicUrl: PUBLIC_URL }),
    };
    const raw = betterAuth(betterAuthOptions({ deps, secret, signInLimit: createSignInLimit(deps), clientMetadataFetch: testTransport }));
    await raw.$context;
    const direct = await raw.handler(
      new Request(`${PUBLIC_URL}/auth/oauth2/create-client`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PUBLIC_URL, cookie },
        body: JSON.stringify(body),
      }),
    );
    expect(direct.status).toBe(404);
    expect(await rows(h, 'select id from auth_oauth_clients')).toEqual([]);
  });

  it('disables each endpoint of the OAuth plugins that the handler does not serve', async () => {
    const h = await open();
    const secret = await h.store.secrets.use(AUTH_SECRET);
    const deps = {
      store: h.store,
      logger: h.logger,
      clock: stepClock(),
      ids: () => {
        throw new Error('unused');
      },
      settings: resolveIdentitySettings({ publicUrl: PUBLIC_URL }),
    };
    const raw = betterAuth(betterAuthOptions({ deps, secret, signInLimit: createSignInLimit(deps) }));
    await raw.$context;
    const served = new Set(['/oauth2/authorize', '/oauth2/consent', '/oauth2/token', '/oauth2/revoke', '/oauth2/public-client', '/jwks']);
    const paths = Object.values(raw.api as Record<string, { path?: string; options?: { metadata?: { SERVER_ONLY?: boolean } } }>)
      .filter((endpoint) => endpoint.options?.metadata?.SERVER_ONLY !== true)
      .map((endpoint) => endpoint.path ?? '')
      .filter((path) => path.startsWith('/oauth2/') || path === '/token');
    expect(paths.length).toBeGreaterThan(10);
    for (const path of paths) {
      if (!served.has(path)) expect(OAUTH_DISABLED_PATHS, path).toContain(path);
    }
  });

  it('maps each field of each Better Auth model to its snake_case column', async () => {
    const h = await open();
    const secret = await h.store.secrets.use(AUTH_SECRET);
    const deps = {
      store: h.store,
      logger: h.logger,
      clock: stepClock(),
      ids: () => {
        throw new Error('unused');
      },
      settings: resolveIdentitySettings({ publicUrl: PUBLIC_URL }),
    };
    const tables = getAuthTables(betterAuthOptions({ deps, secret, signInLimit: createSignInLimit(deps) }));
    for (const [model, { table }] of Object.entries(OAUTH_TABLES)) {
      expect(tables[model]?.modelName, model).toBe(table);
    }
    for (const [model, definition] of Object.entries(tables)) {
      expect(definition.modelName.startsWith('auth_'), model).toBe(true);
      for (const [field, attribute] of Object.entries(definition.fields)) {
        expect(attribute.fieldName ?? field, `${model}.${field}`).toBe(snakeCase(field));
      }
    }
  });

  it('keeps each signing key encrypted with the auth secret', async () => {
    const h = await open();
    await activeAlice(h);
    await flow(h, MCP);
    const keys = await rows(h, 'select id, private_key, public_key from auth_jwks');
    expect(keys.length).toBe(1);
    expect(keys[0].id.startsWith('jwk_')).toBe(true);
    // Better Auth stores the encrypted key as a JSON string of hexadecimal digits, not as a JWK.
    const stored: unknown = JSON.parse(keys[0].private_key);
    expect(typeof stored).toBe('string');
    expect(stored).toMatch(/^[0-9a-f]+$/);
    expect(typeof JSON.parse(keys[0].public_key)).toBe('object');
  });

  it('acceptance 2 still passes: the sign-up endpoint is refused', async () => {
    const h = await open();
    const response = await send(h.identity, 'POST', '/auth/sign-up/email', {
      body: { email: 'mallory@example.com', password: 'a very long password', name: 'Mallory' },
    });
    expect(response.status).toBe(404);
    expect(await rows(h, 'select id from auth_users')).toEqual([]);
  });

  it('acceptance 17: no code, verifier or token appears in a table, log entry or response after its first return', async () => {
    const h = await open();
    await activeAlice(h);
    const { verifier, code, tokens, responses } = await flow(h, MCP);
    const later: Response[] = [];
    const refreshed = await clientRequest(h, 'POST', '/auth/oauth2/token', {
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID, resource: MCP,
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.clone().json()) as Flow['tokens'];
    later.push(refreshed);
    // Better Auth keeps a row for each refresh token, with a hash in place of the token.
    const stored = await rows(h, 'select token from auth_oauth_refresh_tokens');
    expect(stored.length).toBe(2);
    for (const { token } of stored) expect([tokens.refresh_token, rotated.refresh_token]).not.toContain(token);
    const revoked = await clientRequest(h, 'POST', '/auth/oauth2/revoke', {
      token: rotated.refresh_token, token_type_hint: 'refresh_token', client_id: CLIENT_ID,
    });
    expect(revoked.status).toBe(200);
    later.push(revoked);
    // A second use of the code fails, and its answer holds no secret.
    const replay = await clientRequest(h, 'POST', '/auth/oauth2/token', {
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: CLIENT_ID, code_verifier: verifier, resource: MCP,
    });
    expect(replay.status).toBe(400);
    later.push(replay);

    // The code goes back only in the redirect of the consent, and each token only in its token response.
    const secrets = [code, verifier, tokens.access_token, tokens.refresh_token, rotated.access_token, rotated.refresh_token];
    const firstReturn = new Map<string, Response>([
      [code, responses[2] as Response],
      [tokens.access_token, responses[3] as Response],
      [tokens.refresh_token, responses[3] as Response],
      [rotated.access_token, refreshed],
      [rotated.refresh_token, refreshed],
    ]);
    for (const response of [...responses, ...later]) {
      const text = await response.clone().text();
      for (const secret of secrets) {
        if (firstReturn.get(secret) === response) continue;
        expect(text).not.toContain(secret);
        for (const [, value] of response.headers) expect(value).not.toContain(secret);
      }
    }

    const tables = await rows(h, "select table_name from information_schema.tables where table_schema = 'public'");
    for (const { table_name } of tables) {
      const dump = await rows(h, `select t::text as row from "${table_name}" t`);
      for (const { row } of dump) {
        for (const secret of secrets) expect(row, table_name).not.toContain(secret);
      }
    }
    // The revocation and the second use of the code end the token family.
    expect(await rows(h, 'select token from auth_oauth_refresh_tokens where revoked is null')).toEqual([]);

    await h.logger.flush();
    for (const line of h.lines) for (const secret of secrets) expect(line).not.toContain(secret);
  });
});

describe('the migration of the OAuth tables', () => {
  it('migrates a database of milestone 2, and the status lists the new migration until then', async () => {
    const pg = await newPglite();
    const connection = pgliteConnection(pg);
    const base = { connection, masterKeyProvider: envMasterKeyProvider(randomBytes(32)), nodeEnv: 'test' as const, out: () => {} };
    const run = async (contributions: StoreContribution[]): Promise<void> => {
      const db = new Kysely<Database>({ dialect: connection.createDialect() });
      const logger = createLogger({ store: { db, crypto: noCrypto }, out: () => {} });
      await migrate({ ...base, contributions, logger });
      await logger.close();
      await db.destroy();
    };
    try {
      const milestone2: StoreContribution = {
        ...identityContribution,
        migrations: identityContribution.migrations.filter((m) => m.id !== OAUTH_MIGRATION),
      };
      await run([loggerContribution, milestone2]);
      const db = new Kysely<Database>({ dialect: connection.createDialect() });
      expect(await findPendingMigrations(db, [loggerContribution, identityContribution])).toEqual([OAUTH_MIGRATION]);
      await db.destroy();

      await run([loggerContribution, identityContribution]);
      const after = new Kysely<Database>({ dialect: connection.createDialect() });
      expect(await findPendingMigrations(after, [loggerContribution, identityContribution])).toEqual([]);
      await after.destroy();
      const created = await pg.query<{ table_name: string }>(
        "select table_name from information_schema.tables where table_name like 'auth_jwks' or table_name like 'auth_oauth_%' order by 1",
      );
      expect(created.rows.map((r) => r.table_name)).toEqual(Object.values(OAUTH_TABLES).map((t) => t.table).sort());
    } finally {
      await pg.close();
    }
  });
});
