import { ZelkovaError } from '../contracts/index.js';

import type { LinkProviderSetting } from './settings.js';

// The OpenID Connect client of the link from Zelkova: SPECS.md, section Identity,
// part 4, "Linking a channel account", flow 1. It uses the authorization code flow
// with a client secret.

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
 * Reads the discovery document of the issuer.
 * @throws {ZelkovaError} `source_unavailable` if the provider does not answer with a
 *   document of the same issuer.
 */
export async function discover(setting: LinkProviderSetting): Promise<ProviderEndpoints> {
  const { status, body } = await send(setting.provider, `${setting.issuer}/.well-known/openid-configuration`);
  const { issuer, authorization_endpoint: authorization, token_endpoint: token } = body;
  if (status !== 200 || issuer !== setting.issuer || typeof authorization !== 'string' || typeof token !== 'string') {
    throw unavailable(setting.provider);
  }
  return { issuer, authorizationEndpoint: authorization, tokenEndpoint: token };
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
 * Exchanges the code for an ID token and reads the chat account from it. Identity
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
  const { status, body } = await send(setting.provider, endpoints.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: request.code,
      redirect_uri: request.redirectUri,
      client_id: setting.clientId,
      client_secret: request.clientSecret,
    }),
  });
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
  // Slack: the user ID is `sub`, and the team ID is a claim of its own.
  const tenant = claims['https://slack.com/team_id'];
  if (typeof tenant !== 'string' || tenant === '') throw refused(setting.provider, 'id_token_invalid');
  const name = claims['name'];
  return { externalId: sub, tenant, displayName: typeof name === 'string' && name !== '' ? name : null };
}
