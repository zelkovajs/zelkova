import { ZelkovaError } from '../contracts/index.js';

import type { LinkProviderSetting } from './settings.js';

// The OpenID Connect client of the link from Zelkova: SPECS.md, section Identity,
// part 4, "Linking a channel account", flow 1. It uses the authorization code flow
// with a client secret. Discord is not an OpenID Connect provider, so it uses the
// OAuth 2.0 part of the same flow and reads the user from the Discord API.

/** The time limit of one request to the provider. */
export const PROVIDER_TIMEOUT_MS = 10_000;

/** The endpoints of the provider, from its discovery document. */
export interface ProviderEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
}

/** The chat account that the provider signed in. */
export interface ProviderAccount {
  externalId: string;
  tenant: string;
  displayName: string | null;
}

function unavailable(provider: string): ZelkovaError {
  return new ZelkovaError('source_unavailable', `The sign-in service of ${provider} did not answer. Try again later.`, { provider });
}

function refused(provider: string, reason: string): ZelkovaError {
  return new ZelkovaError('invalid_input', `The sign-in service of ${provider} refused the sign-in. Start the link again.`, {
    provider,
    reason,
  });
}

async function send(provider: string, url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('The body is not a JSON object.');
    return { status: response.status, body: body as Record<string, unknown> };
  } catch {
    throw unavailable(provider);
  }
}

/**
 * Reads the discovery document of the issuer. Discord has no discovery document, so
 * its endpoints are fixed paths under the base URL in `issuer`.
 * @throws {ZelkovaError} `source_unavailable` if the provider does not answer with a
 *   document of the same issuer.
 */
export async function discover(setting: LinkProviderSetting): Promise<ProviderEndpoints> {
  if (setting.provider === 'discord') {
    return {
      issuer: setting.issuer,
      authorizationEndpoint: `${setting.issuer}/oauth2/authorize`,
      tokenEndpoint: `${setting.issuer}/api/v10/oauth2/token`,
    };
  }
  const { status, body } = await send(setting.provider, `${setting.issuer}/.well-known/openid-configuration`);
  const { issuer, authorization_endpoint: authorization, token_endpoint: token } = body;
  // The setting has no trailing slash, but some issuers have one, such as `https://example.auth0.com/`.
  if (
    status !== 200 ||
    typeof issuer !== 'string' ||
    issuer.replace(/\/+$/, '') !== setting.issuer ||
    typeof authorization !== 'string' ||
    typeof token !== 'string'
  ) {
    throw unavailable(setting.provider);
  }
  return { issuer, authorizationEndpoint: authorization, tokenEndpoint: token };
}

/**
 * The URL of the sign-in page of the provider. An OpenID Connect provider gets the
 * scopes `openid profile` and the nonce. Discord gets the scope `identify` and no nonce.
 */
export function authorizationUrl(
  setting: LinkProviderSetting,
  endpoints: ProviderEndpoints,
  request: { redirectUri: string; state: string; nonce: string },
): string {
  const discord = setting.provider === 'discord';
  const url = new URL(endpoints.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: setting.clientId,
    scope: discord ? 'identify' : 'openid profile',
    redirect_uri: request.redirectUri,
    state: request.state,
    ...(discord ? {} : { nonce: request.nonce }),
  }).toString();
  return url.toString();
}

/** The claims of a JWT, without a check of its signature. */
function claimsOf(jwt: string): Record<string, unknown> | null {
  const part = jwt.split('.')[1];
  if (part === undefined) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null && !Array.isArray(claims) ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Exchanges the code for an ID token and reads the chat account from it. For Discord,
 * it exchanges the code for an access token and reads the user from the API. Identity
 * gets the ID token straight from the token endpoint over TLS, so TLS proves its
 * origin and identity does not check its signature (OpenID Connect Core 1.0, 3.1.3.7).
 * Identity checks the issuer, the audience, the expiry and the nonce.
 * @throws {ZelkovaError} `invalid_input` if the provider refuses the code or gives an
 *   ID token that fails a check. `source_unavailable` if the provider does not answer.
 */
export async function exchange(
  setting: LinkProviderSetting,
  endpoints: ProviderEndpoints,
  request: { code: string; redirectUri: string; clientSecret: string; nonce: string; now: Date },
): Promise<ProviderAccount> {
  const form = new URLSearchParams({ grant_type: 'authorization_code', code: request.code, redirect_uri: request.redirectUri });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (setting.provider === 'oidc') {
    // Each OAuth server supports HTTP Basic (RFC 6749, 2.3.1), and OpenID Connect makes it the default.
    const pair = `${encodeURIComponent(setting.clientId)}:${encodeURIComponent(request.clientSecret)}`;
    headers['authorization'] = `Basic ${Buffer.from(pair).toString('base64')}`;
  } else {
    // Slack and Discord take the client in the body.
    form.set('client_id', setting.clientId);
    form.set('client_secret', request.clientSecret);
  }
  const { status, body } = await send(setting.provider, endpoints.tokenEndpoint, { method: 'POST', headers, body: form });
  if (setting.provider === 'discord') return discordAccount(setting, endpoints, status, body);
  // Slack answers an error with 200 and `ok: false`, so the ID token decides.
  if (typeof body['id_token'] !== 'string') {
    if (status >= 500) throw unavailable(setting.provider);
    throw refused(setting.provider, 'token_refused');
  }
  const claims = claimsOf(body['id_token']);
  if (claims === null) throw refused(setting.provider, 'id_token_invalid');
  const { iss, aud, exp, nonce, sub } = claims;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (
    iss !== endpoints.issuer ||
    !audiences.includes(setting.clientId) ||
    typeof exp !== 'number' ||
    exp * 1000 <= request.now.getTime() ||
    nonce !== request.nonce ||
    typeof sub !== 'string' ||
    sub === ''
  ) {
    throw refused(setting.provider, 'id_token_invalid');
  }
  const name = claims['name'];
  const displayName = typeof name === 'string' && name !== '' ? name : null;
  // A generic provider: `sub` is unique only inside one issuer, so the issuer is the tenant.
  if (setting.provider === 'oidc') return { externalId: sub, tenant: endpoints.issuer, displayName };
  // Slack: the user ID is `sub`, and the team ID is a claim of its own.
  const tenant = claims['https://slack.com/team_id'];
  if (typeof tenant !== 'string' || tenant === '') throw refused(setting.provider, 'id_token_invalid');
  return { externalId: sub, tenant, displayName };
}

/**
 * Reads the Discord user with the access token of the token response. The user ID is
 * the external ID. Discord user IDs are global, so the tenant is empty.
 */
async function discordAccount(
  setting: LinkProviderSetting,
  endpoints: ProviderEndpoints,
  status: number,
  body: Record<string, unknown>,
): Promise<ProviderAccount> {
  const token = body['access_token'];
  if (typeof token !== 'string' || token === '') {
    if (status >= 500) throw unavailable(setting.provider);
    throw refused(setting.provider, 'token_refused');
  }
  const user = await send(setting.provider, `${endpoints.issuer}/api/v10/users/@me`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  const { id, global_name: globalName, username } = user.body;
  if (user.status >= 500) throw unavailable(setting.provider);
  if (user.status !== 200 || typeof id !== 'string' || id === '') throw refused(setting.provider, 'user_invalid');
  const name = [globalName, username].find((value): value is string => typeof value === 'string' && value !== '');
  return { externalId: id, tenant: '', displayName: name ?? null };
}
