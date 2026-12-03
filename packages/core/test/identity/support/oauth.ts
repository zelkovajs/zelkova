import { createHash, randomBytes } from 'node:crypto';

import { expect } from 'vitest';

import { createAccess, grantsOf } from '../../../src/access/index.js';
import type { RoleDefinition, RunningAccess } from '../../../src/access/index.js';
import type { ClientMetadataFetch } from '../../../src/identity/index.js';
import { declared } from '../../access/support/fakes.js';
import { PUBLIC_URL, cookiesOf, send } from './harness.js';
import type { IdentityHarness } from './harness.js';

// The authorization code flow of an OAuth client through the HTTP handler of identity.
// The tests of the OAuth server, of the client grants and of the web server share
// these helpers. Each helper needs only the identity module of a harness.

/** A harness with an identity module, for example the harness of the web server. */
export type HasIdentity = Pick<IdentityHarness, 'identity'>;

export const PASSWORD = 'correct horse battery';
export const ISSUER = `${PUBLIC_URL}/auth`;
export const MCP = `${PUBLIC_URL}/mcp`;
export const API = `${PUBLIC_URL}/v1`;
export const CLIENT_ID = 'https://clients.zelkova.test/claude.json';
export const REDIRECT_URI = 'http://127.0.0.1:43117/callback';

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
export const testTransport: ClientMetadataFetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const document = url.hostname.endsWith('.test') ? DOCUMENTS[url.href] : undefined;
  if (url.hostname.endsWith('.test')) {
    return document === undefined
      ? new Response('not found', { status: 404 })
      : Response.json(document, { headers: { 'cache-control': 'max-age=60' } });
  }
  throw new Error(`The test transport refuses ${url.host}.`);
};

/**
 * Gives identity access management with these application roles. The consent reads
 * the permissions of the account through it.
 */
export async function attachAccess(h: IdentityHarness, roles: Record<string, RoleDefinition> = {}): Promise<RunningAccess> {
  const permissions: Record<string, string[]> = {};
  for (const definition of Object.values(roles)) {
    for (const p of grantsOf(definition)) permissions[p] = ['tool:test'];
  }
  const access = await createAccess({
    roles,
    declared: declared(permissions),
    identity: h.identity.roles,
    logger: h.logger,
    secrets: h.store.secrets,
    out: () => {},
  });
  h.identity.attachAccess(access);
  return access;
}

/** A request of the OAuth client itself. A client sends no `Origin` header and no cookie. */
export async function clientRequest(
  h: HasIdentity,
  method: 'GET' | 'POST',
  path: string,
  form?: Record<string, string>,
): Promise<Response> {
  return h.identity.httpHandler(
    new Request(`${PUBLIC_URL}${path}`, {
      method,
      ...(form !== undefined
        ? { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }
        : {}),
    }),
  );
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizePath(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, value);
  return `/auth/oauth2/authorize?${query.toString()}`;
}

export function locationOf(response: Response): URL {
  const location = response.headers.get('location');
  expect(location, `status ${response.status}`).not.toBeNull();
  return new URL(location ?? '', PUBLIC_URL);
}

/** The payload of a JWT, without a check of its signature. */
export function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

export interface Flow {
  verifier: string;
  code: string;
  tokens: Tokens;
  /** The session cookie of the person after the sign-in. */
  cookie: string;
  responses: Response[];
}

export interface FlowOptions {
  /** The person who signs in. The default is Alice. */
  email?: string;
  /** The ticked permissions of the consent. The default is an empty list. */
  permissions?: unknown;
  /** The `prompt` value of the authorization request, for example `consent`. */
  prompt?: string;
}

/**
 * The authorization code flow with PKCE through HTTP: the authorization request, the
 * sign-in with `oauth_query`, the consent and the token request. The person exists.
 * If a consent for the client exists and `prompt` is not `consent`, the sign-in goes
 * on to the client at once, and the flow sends no consent.
 */
export async function flow(h: HasIdentity, resource: string, options: FlowOptions = {}): Promise<Flow> {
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
      prompt: options.prompt,
    }),
  );
  responses.push(authorized);
  // A person with no session goes to the sign-in page with the signed query.
  const signInPage = locationOf(authorized);
  expect(signInPage.pathname).toBe('/sign-in');
  expect(signInPage.searchParams.get('sig')).toBeTruthy();

  const signedIn = await send(h.identity, 'POST', '/auth/sign-in/email', {
    body: { email: options.email ?? 'alice@example.com', password: PASSWORD, oauth_query: signInPage.search.slice(1) },
  });
  responses.push(signedIn);
  expect(signedIn.status).toBe(200);
  const cookie = cookiesOf(signedIn);
  const next = (await signedIn.clone().json()) as { redirect: boolean; url: string };
  expect(next.redirect).toBe(true);

  let back = new URL(next.url, PUBLIC_URL);
  if (back.pathname === '/consent') {
    // A signed-in person goes to the consent page with the same kind of query.
    expect(back.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(back.searchParams.get('scope')).toBe('zelkova offline_access');
    expect(back.searchParams.getAll('resource')).toEqual([resource]);
    const consented = await consent(h, cookie, back, options.permissions ?? []);
    responses.push(consented);
    expect(consented.status, await consented.clone().text()).toBe(200);
    back = new URL(((await consented.clone().json()) as { url: string }).url);
  }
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
  const tokens = (await token.clone().json()) as Tokens;
  return { verifier, code, tokens, cookie, responses };
}

/** The decision of the consent page: `POST /auth/oauth2/consent` with the signed query of the page. */
export function consent(h: HasIdentity, cookie: string, page: URL, permissions: unknown, accept = true): Promise<Response> {
  return send(h.identity, 'POST', '/auth/oauth2/consent', {
    cookie,
    body: {
      accept,
      oauth_query: page.search.slice(1),
      ...(permissions === undefined ? {} : { zelkova_permissions: permissions }),
    },
  });
}

/** A refresh token request of the client. */
export function refresh(h: HasIdentity, token: string, resource = MCP): Promise<Response> {
  return clientRequest(h, 'POST', '/auth/oauth2/token', {
    grant_type: 'refresh_token',
    refresh_token: token,
    client_id: CLIENT_ID,
    resource,
  });
}
