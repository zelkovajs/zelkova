import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The OAuth client that the fake accepts. */
export const CLIENT = { clientId: 'fake-client-id', clientSecret: 'fake-client-secret-5c1d' } as const;

/** One code of the consent step, with the PKCE challenge and the redirect URI. */
interface IssuedCode {
  challenge: string;
  redirectUri: string;
}

/**
 * An in-process fake of an OAuth provider on 127.0.0.1. No test calls a real provider.
 *
 * - `POST /token` with `grant_type=refresh_token` returns a new access token for a
 *   known refresh token, or `400 invalid_grant`.
 * - `POST /token` with `grant_type=authorization_code` exchanges a code of `consent`
 *   once. It checks the PKCE verifier and the redirect URI.
 * - `consent(url)` is the browser step of the person: it reads the authorization URL,
 *   and returns the redirect address with a code and the state.
 */
export class FakeOAuth {
  /** The refresh tokens that the token endpoint accepts. */
  readonly refreshTokens = new Set<string>(['fake-refresh-token-9e2b']);
  /** Each access token that the token endpoint sent, in order. */
  readonly accessTokens: string[] = [];
  /** The number of refresh requests. */
  refreshes = 0;
  /** The `expires_in` of each new access token. `undefined` sends no `expires_in`. */
  expiresIn: number | undefined = 3600;
  /** The time that the token endpoint waits before it answers. */
  delayMs = 0;
  /** If it is set, the token endpoint answers with this status and body. */
  failWith: { status: number; body: unknown; headers?: Record<string, string> } | null = null;
  /** If it is set, each refresh reply holds a new refresh token. */
  rotate = false;
  /** If it is `false`, the code exchange sends no refresh token. */
  sendRefreshToken = true;
  /** The authorization URLs of the consent step. */
  readonly consents: URL[] = [];

  readonly #codes = new Map<string, IssuedCode>();
  #server: Server | null = null;
  #baseUrl: string | null = null;

  get baseUrl(): string {
    if (this.#baseUrl === null) throw new Error('The fake OAuth provider does not listen yet.');
    return this.#baseUrl;
  }

  get tokenUrl(): string {
    return `${this.baseUrl}/token`;
  }

  get authorizeUrl(): string {
    return `${this.baseUrl}/authorize`;
  }

  /** The refresh token of the stored secret. */
  get refreshToken(): string {
    return [...this.refreshTokens][0]!;
  }

  /** The stored secret of the adapter. */
  secret(refreshToken: string = this.refreshToken): string {
    return JSON.stringify({ ...CLIENT, refreshToken });
  }

  /** The access token that the token endpoint sent last. */
  get lastAccessToken(): string | undefined {
    return this.accessTokens.at(-1);
  }

  consent(authorizationUrl: string): string {
    const url = new URL(authorizationUrl);
    this.consents.push(url);
    const params = url.searchParams;
    if (params.get('client_id') !== CLIENT.clientId || params.get('response_type') !== 'code') throw new Error('The authorization URL is not valid.');
    const code = `code-${randomBytes(8).toString('hex')}`;
    const redirectUri = params.get('redirect_uri')!;
    this.#codes.set(code, { challenge: params.get('code_challenge')!, redirectUri });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', params.get('state')!);
    return back.toString();
  }

  async listen(): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
          res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
        };
        const answer = (): void => {
          if (req.method !== 'POST' || req.url !== '/token') return json(404, { error: 'not_found' });
          const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          if (form.get('client_id') !== CLIENT.clientId || form.get('client_secret') !== CLIENT.clientSecret) return json(401, { error: 'invalid_client' });
          const grant = form.get('grant_type');
          if (grant === 'refresh_token') {
            this.refreshes += 1;
            if (this.failWith !== null) return json(this.failWith.status, this.failWith.body, this.failWith.headers);
            const refreshToken = form.get('refresh_token') ?? '';
            if (!this.refreshTokens.has(refreshToken)) return json(400, { error: 'invalid_grant', error_description: `Bad token ${refreshToken}` });
            const reply: Record<string, unknown> = { access_token: this.#newAccessToken(), token_type: 'Bearer' };
            if (this.expiresIn !== undefined) reply['expires_in'] = this.expiresIn;
            if (this.rotate) {
              this.refreshTokens.delete(refreshToken);
              const next = `fake-refresh-token-${randomBytes(4).toString('hex')}`;
              this.refreshTokens.add(next);
              reply['refresh_token'] = next;
            }
            return json(200, reply);
          }
          if (grant === 'authorization_code') {
            const issued = this.#codes.get(form.get('code') ?? '');
            this.#codes.delete(form.get('code') ?? '');
            const verifier = form.get('code_verifier') ?? '';
            const challenge = createHash('sha256').update(verifier).digest('base64url');
            if (issued === undefined || issued.challenge !== challenge || issued.redirectUri !== form.get('redirect_uri')) {
              return json(400, { error: 'invalid_grant', error_description: `Bad code ${form.get('code')} ${CLIENT.clientSecret}` });
            }
            const reply: Record<string, unknown> = { access_token: this.#newAccessToken(), token_type: 'Bearer', expires_in: 3600 };
            if (this.sendRefreshToken) reply['refresh_token'] = this.refreshToken;
            return json(200, reply);
          }
          return json(400, { error: 'unsupported_grant_type' });
        };
        if (this.delayMs > 0) setTimeout(answer, this.delayMs);
        else answer();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#server = server;
    this.#baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #newAccessToken(): string {
    const token = `fake-access-token-${randomBytes(6).toString('hex')}`;
    this.accessTokens.push(token);
    return token;
  }
}
