import { createHash, randomBytes } from 'node:crypto';

import { ZelkovaError } from '../contracts/index.js';
import type { ClientMetadataFetch } from '../identity/index.js';

/** The client ID of the OAuth client that each test instance serves. */
export const TEST_CLIENT_ID = 'https://clients.zelkova.test/test-client.json';

/** The redirect URI that `accessToken` sends. No server listens on it: the helper reads the code from the redirect. */
export const TEST_REDIRECT_URI = 'http://127.0.0.1:43117/callback';

/**
 * A Client ID Metadata Document of an OAuth client. `client_id` is the URL of the
 * document, on a host under `.test`, for example `https://clients.zelkova.test/my-client.json`.
 */
export interface ClientMetadataDocument {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  grant_types?: string[];
  response_types?: string[];
  token_endpoint_auth_method?: string;
  [field: string]: unknown;
}

/** The document of `TEST_CLIENT_ID`: a public client with PKCE and loopback redirect URIs. */
export const TEST_CLIENT_DOCUMENT: ClientMetadataDocument = {
  client_id: TEST_CLIENT_ID,
  client_name: 'Zelkova test client',
  redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};

/**
 * The in-process fetch transport of SPECS.md, section Testing module. It answers a
 * client ID on a host under `.test` from `documents`, and 404 for an unknown one on
 * such a host. It refuses each other host, so a test never reads the network.
 * @throws {ZelkovaError} `invalid_input` if a document has a client ID that is not an HTTPS URL on a `.test` host.
 */
export function testClientMetadataTransport(documents: readonly ClientMetadataDocument[]): ClientMetadataFetch {
  const byId = new Map<string, ClientMetadataDocument>();
  for (const document of documents) {
    const url = parseUrl(document.client_id);
    if (url === null || url.protocol !== 'https:' || !isTestHost(url.hostname)) {
      throw new ZelkovaError('invalid_input', `The client ID "${document.client_id}" must be an HTTPS URL on a host under .test.`);
    }
    byId.set(url.href, document);
  }
  return async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!isTestHost(url.hostname)) throw new Error(`The test transport of Client ID Metadata Documents refuses the host ${url.host}.`);
    const document = byId.get(url.href);
    return document === undefined
      ? new Response('not found', { status: 404 })
      : Response.json(document, { headers: { 'cache-control': 'max-age=60' } });
  };
}

/** The resource of a token: `mcp` for `<publicUrl>/mcp`, and `v1` for `<publicUrl>/v1`. */
export type TestTokenResource = 'mcp' | 'v1';

export interface AccessTokenOptions {
  /** The email of an active account with a password. */
  email: string;
  password: string;
  /** The default is `mcp`. */
  resource?: TestTokenResource;
  /** The client ID. The default is `TEST_CLIENT_ID`. Another client needs its document in the option `clientMetadataDocuments`. */
  clientId?: string;
}

export interface TestTokens {
  /** The JWT for the header `Authorization: Bearer <accessToken>`. */
  accessToken: string;
  refreshToken: string;
  /** The lifetime of the access token, in seconds. */
  expiresIn: number;
  scope: string;
  /** The full URL of the resource, for example `http://localhost:41234/mcp`. */
  resource: string;
}

/**
 * The authorization code flow with PKCE through HTTP, as an MCP client does it: the
 * authorization request, the sign-in with `oauth_query`, the consent and the token
 * request. The account accepts the consent with each permission ticked, so the
 * grant has the scope `all`.
 * @throws {Error} if a step does not give the expected response. The message names the step and its status.
 */
export async function requestAccessToken(publicUrl: string, options: AccessTokenOptions): Promise<TestTokens> {
  const resource = `${publicUrl}/${options.resource ?? 'mcp'}`;
  const clientId = options.clientId ?? TEST_CLIENT_ID;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(8).toString('base64url');

  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: TEST_REDIRECT_URI,
    scope: 'zelkova offline_access',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
  });
  // The client opens the authorization URL in the browser of the person. Node's fetch
  // sends `sec-fetch-mode: cors`, so Better Auth answers with `{ redirect, url }` in
  // place of a redirect. `nextUrl` reads both forms.
  const authorized = await fetch(`${publicUrl}/auth/oauth2/authorize?${query.toString()}`, { redirect: 'manual' });
  const signInPage = new URL(await nextUrl('authorize', authorized), publicUrl);
  if (signInPage.pathname !== '/sign-in') throw new Error(`The OAuth step authorize went to ${signInPage.pathname}, not to /sign-in.`);

  // The browser of the person sends the Origin header of the console.
  const signedIn = await browserPost(publicUrl, '/auth/sign-in/email', {
    email: options.email,
    password: options.password,
    oauth_query: signInPage.search.slice(1),
  });
  if (signedIn.status !== 200) throw await stepError('sign-in', signedIn);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const consentPage = new URL(((await signedIn.json()) as { url: string }).url, publicUrl);
  if (consentPage.pathname !== '/consent') throw new Error(`The OAuth step sign-in went to ${consentPage.pathname}, not to /consent.`);

  // The consent page ticks each permission that the account can give to a client: its
  // permissions in a session, without `zelkova:`. The grant then has the scope `all`.
  const me = await fetch(`${publicUrl}/v1/me`, { headers: { origin: publicUrl, cookie } });
  if (me.status !== 200) throw await stepError('consent', me);
  const held = ((await me.json()) as { access: { permissions: string[] } }).access.permissions;
  const ticked = held.filter((p) => !p.startsWith('zelkova:'));
  const consented = await browserPost(
    publicUrl,
    '/auth/oauth2/consent',
    { accept: true, oauth_query: consentPage.search.slice(1), zelkova_permissions: ticked },
    cookie,
  );
  if (consented.status !== 200) throw await stepError('consent', consented);
  const back = new URL(((await consented.json()) as { url: string }).url);
  const code = back.searchParams.get('code');
  if (code === null || back.searchParams.get('state') !== state) throw new Error(`The OAuth step consent gave no code: ${back.href}`);

  const token = await fetch(`${publicUrl}/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: TEST_REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  if (token.status !== 200) throw await stepError('token', token);
  const body = (await token.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string };
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in, scope: body.scope, resource };
}

function browserPost(publicUrl: string, path: string, body: unknown, cookie?: string): Promise<Response> {
  const headers = new Headers({ origin: publicUrl, 'content-type': 'application/json' });
  if (cookie !== undefined) headers.set('cookie', cookie);
  return fetch(`${publicUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
}

/** The next URL of a step: the `location` header of a redirect, or `url` of a JSON body `{ redirect: true, url }`. */
async function nextUrl(step: string, response: Response): Promise<string> {
  const location = response.headers.get('location');
  if (location !== null) return location;
  if (response.status === 200) {
    const body = (await response.json()) as { redirect?: boolean; url?: string };
    if (body.redirect === true && typeof body.url === 'string') return body.url;
    throw new Error(`The OAuth step ${step} gave no redirect: ${JSON.stringify(body)}`);
  }
  throw await stepError(step, response);
}

async function stepError(step: string, response: Response, got?: string): Promise<Error> {
  const text = await response.text().catch(() => '');
  return new Error(`The OAuth step ${step} gave ${got ?? `the status ${response.status}`}. ${text}`.trim());
}

function isTestHost(hostname: string): boolean {
  return hostname.endsWith('.test');
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
