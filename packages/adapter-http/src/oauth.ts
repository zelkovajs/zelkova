import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';

import { retryAfterSeconds } from './errors.js';

/** The OAuth client and the refresh token of the stored secret. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** One access token, and the time at which the adapter gets a new one. */
interface CachedToken {
  value: string;
  /** Milliseconds since the epoch. `Infinity` if the token endpoint gave no `expires_in`. */
  refreshAt: number;
}

/** The longest margin before the expiry. The adapter gets a new token this time before the expiry. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * The error codes of RFC 6749, section 5.2. An error message quotes the `error` of the
 * token endpoint only if it is one of these codes, because a different text can hold a
 * secret.
 */
const OAUTH_ERRORS: ReadonlySet<string> = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
]);

/** An access token: visible ASCII characters only, so that it can go in a header. */
const TOKEN_VALUE = /^[\x21-\x7e]+$/;

/**
 * Gets an access token from a refresh token, and keeps it until shortly before its
 * expiry. Concurrent calls share one request to the token endpoint.
 *
 * No error of this class holds the access token, the client secret or the refresh
 * token. An error quotes only a status and an error code of RFC 6749.
 */
export class OAuthTokenSource {
  readonly #tokenUrl: URL;
  readonly #timeoutMs: number;
  /** The token endpoint can send a new refresh token. The adapter keeps it in memory only. */
  #client: OAuthClient;
  #cached: CachedToken | null = null;
  #pending: Promise<CachedToken> | null = null;

  constructor(tokenUrl: URL, client: OAuthClient, timeoutMs: number) {
    this.#tokenUrl = tokenUrl;
    this.#client = client;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Returns a valid access token. If the cache holds no valid token, it gets a new one.
   * `cached` is `true` if the token came from the cache.
   * An abort of `signal` stops the wait of this caller. The request to the token
   * endpoint continues for the other callers, and it stops at the timeout.
   * @throws {ZelkovaError} with the code `source_unavailable` and the reason
   *   `credential_rejected` if the token endpoint refuses the refresh token.
   */
  async token(signal: AbortSignal): Promise<{ value: string; cached: boolean }> {
    const cached = this.#cached;
    if (cached !== null && Date.now() < cached.refreshAt) return { value: cached.value, cached: true };
    if (this.#pending === null) {
      const pending = this.#refresh().finally(() => {
        if (this.#pending === pending) this.#pending = null;
      });
      this.#pending = pending;
    }
    return { value: (await untilAbort(this.#pending, signal)).value, cached: false };
  }

  /**
   * Removes `value` from the cache after the API rejected it. The next call of `token`
   * gets a new token. If the cache already holds a different token, it does not change.
   */
  invalidate(value: string): void {
    if (this.#cached?.value === value) this.#cached = null;
  }

  async #refresh(): Promise<CachedToken> {
    const client = this.#client;
    const controller = new AbortController();
    // Node.js runs a timer above 2^31 - 1 ms after 1 ms, so a longer timeout waits that long (#808).
    const timer = setTimeout(() => controller.abort(), Math.min(this.#timeoutMs, 2 ** 31 - 1));
    let status: number;
    let headers: Headers;
    let text: string;
    try {
      const response = await fetch(this.#tokenUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: client.refreshToken,
          client_id: client.clientId,
          client_secret: client.clientSecret,
        }).toString(),
        signal: controller.signal,
        // The token URL is fixed, so the adapter does not follow a redirect with the secrets.
        redirect: 'manual',
      });
      status = response.status;
      headers = response.headers;
      text = await response.text();
    } catch (cause) {
      if (controller.signal.aborted) {
        throw new ZelkovaError('timeout', `The token endpoint of the HTTP API adapter did not answer in ${this.#timeoutMs}ms.`, { reason: 'token_timeout' }, { cause });
      }
      // The cause can name the host, but not the body of the request.
      throw new ZelkovaError('source_unavailable', 'The HTTP API adapter cannot reach the token endpoint.', { reason: 'unreachable' }, { cause });
    } finally {
      clearTimeout(timer);
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
    } catch {
      // The checks below report a body that is not JSON.
    }
    if (status < 200 || status >= 300) throw toTokenError(status, headers, body['error']);

    const { access_token: value, token_type: type, expires_in: expiresIn, refresh_token: refreshToken } = body;
    if (typeof value !== 'string' || !TOKEN_VALUE.test(value)) {
      throw new ZelkovaError('internal', 'The token endpoint of the HTTP API adapter sent no valid access token.', { status, reason: 'bad_token_reply' });
    }
    if (type !== undefined && (typeof type !== 'string' || type.toLowerCase() !== 'bearer')) {
      throw new ZelkovaError('internal', 'The token endpoint of the HTTP API adapter sent a token that is not a bearer token.', { status, reason: 'bad_token_reply' });
    }
    if (typeof refreshToken === 'string' && refreshToken !== '') this.#client = { ...client, refreshToken };
    const seconds = typeof expiresIn === 'string' ? Number(expiresIn) : expiresIn;
    let refreshAt = Number.POSITIVE_INFINITY;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      const lifetime = seconds * 1000;
      refreshAt = Date.now() + lifetime - Math.min(EXPIRY_MARGIN_MS, lifetime / 2);
    }
    const token = { value, refreshAt };
    this.#cached = token;
    return token;
  }
}

/** Waits for `promise`. If `signal` aborts first, it throws the abort error of the call. */
async function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Turns a status of the token endpoint that is not 2xx into a contract error.
 *
 * - `400`, `401` and `403` are `source_unavailable` with `details.reason = 'credential_rejected'`.
 * - `429` is `rate_limited`, with `details.retryAfter` if the endpoint sends `Retry-After`.
 * - `5xx` is `source_unavailable` with the reason `server_error`.
 * - A redirect and each other status are `internal`.
 */
function toTokenError(status: number, headers: Headers, error: unknown): ZelkovaError {
  const code = oauthErrorCode(error);
  const note = code === undefined ? `status ${status}` : `status ${status}, ${code}`;
  const where = 'The token endpoint of the HTTP API adapter';
  const retryAfter = retryAfterSeconds(headers.get('retry-after'));
  const retry = retryAfter === undefined ? {} : { retryAfter: `${retryAfter}s` };
  const extra = code === undefined ? {} : { error: code };
  if (status === 400 || status === 401 || status === 403) {
    return new ZelkovaError('source_unavailable', `${where} refused the refresh token (${note}). Run the login command again.`, {
      status,
      reason: 'credential_rejected',
      ...extra,
    });
  }
  if (status === 429) return new ZelkovaError('rate_limited', `${where} limited the rate of calls (${note}).`, { status, ...retry });
  if (status >= 500) return new ZelkovaError('source_unavailable', `${where} failed (${note}).`, { status, reason: 'server_error', ...retry });
  if (status >= 300 && status < 400) {
    return new ZelkovaError('internal', `${where} sent a redirect, and the adapter does not follow one.`, { status, reason: 'redirect_refused' });
  }
  return new ZelkovaError('internal', `${where} failed (${note}).`, { status, ...extra });
}

/** The `error` of a token reply if it is an error code of RFC 6749, else `undefined`. A different text can hold a secret. */
export function oauthErrorCode(error: unknown): string | undefined {
  return typeof error === 'string' && OAUTH_ERRORS.has(error) ? error : undefined;
}
