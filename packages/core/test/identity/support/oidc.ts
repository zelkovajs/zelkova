import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// A fake OpenID Connect provider for the link from Zelkova (flow 1). It answers as the
// Slack sign-in does: the ID token holds the user ID in `sub` and the team ID in
// `https://slack.com/team_id`. Nobody can sign in to the real Slack in a test.

export const FAKE_CLIENT_ID = 'zelkova-test-client';
export const FAKE_CLIENT_SECRET = 'fake-client-secret';

/** The chat account that the next sign-in gives. */
export interface FakeUser {
  sub: string;
  team: string;
  name?: string;
}

export interface FakeOidcProvider {
  /** The issuer: `http://127.0.0.1:<port>`. */
  issuer: string;
  /** The chat account that the next sign-in gives. A test changes it. */
  user: FakeUser;
  /** Changes the claims of the next ID token, for example a wrong nonce. */
  claims: Record<string, unknown>;
  /** The body of each token request, as form fields. */
  tokenRequests: Record<string, string>[];
  close(): Promise<void>;
}

interface Grant {
  redirectUri: string;
  nonce: string;
  user: FakeUser;
}

/**
 * Starts the fake provider on a free port. `/authorize` signs in `user` at once and
 * sends the browser back to the redirect URL with a new code and the `state`.
 */
export async function startFakeOidcProvider(user: FakeUser = { sub: 'U1', team: 'T1', name: 'Alice Slack' }): Promise<FakeOidcProvider> {
  const grants = new Map<string, Grant>();
  const provider: FakeOidcProvider = {
    issuer: '',
    user,
    claims: {},
    tokenRequests: [],
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const json = (response: import('node:http').ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', provider.issuer);
    if (url.pathname === '/.well-known/openid-configuration') {
      json(response, 200, {
        issuer: provider.issuer,
        authorization_endpoint: `${provider.issuer}/authorize`,
        token_endpoint: `${provider.issuer}/token`,
      });
      return;
    }
    if (url.pathname === '/authorize') {
      const code = randomBytes(16).toString('hex');
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      grants.set(code, { redirectUri, nonce: url.searchParams.get('nonce') ?? '', user: { ...provider.user } });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      response.writeHead(302, { location: back.toString() }).end();
      return;
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      let raw = '';
      request.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
      request.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(raw));
        provider.tokenRequests.push(form);
        const grant = grants.get(form['code'] ?? '');
        grants.delete(form['code'] ?? '');
        if (
          grant === undefined ||
          form['client_id'] !== FAKE_CLIENT_ID ||
          form['client_secret'] !== FAKE_CLIENT_SECRET ||
          form['redirect_uri'] !== grant.redirectUri
        ) {
          // Slack answers an error with 200 and `ok: false`.
          json(response, 200, { ok: false, error: 'invalid_code' });
          return;
        }
        const payload = {
          iss: provider.issuer,
          aud: FAKE_CLIENT_ID,
          sub: grant.user.sub,
          exp: Math.floor(Date.now() / 1000) + 3600,
          iat: Math.floor(Date.now() / 1000),
          nonce: grant.nonce,
          'https://slack.com/team_id': grant.user.team,
          ...(grant.user.name !== undefined ? { name: grant.user.name } : {}),
          ...provider.claims,
        };
        const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
        json(response, 200, { ok: true, access_token: 'fake', id_token: `${part({ alg: 'RS256' })}.${part(payload)}.c2ln` });
      });
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
}
