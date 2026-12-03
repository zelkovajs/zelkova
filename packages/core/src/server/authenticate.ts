import type { FastifyReply, FastifyRequest } from 'fastify';

import { ZelkovaError } from '../contracts/index.js';
import type { Caller } from '../contracts/index.js';
import type { Authenticator } from '../identity/index.js';

/** The methods that change nothing, so a cookie request with them needs no `Origin` check. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Copies the headers of a Fastify request into a Web `Headers` object. */
export function webHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

/** The prefix of a user adapter credential. User adapters arrive in milestone 4. */
const ADAPTER_CREDENTIAL_PREFIX = 'zka_';

/** The token of an `Authorization: Bearer <token>` header, or null for a different scheme. */
export function bearerTokenOf(authorization: string): string | null {
  const match = /^Bearer +([A-Za-z0-9\-._~+/]+=*) *$/i.exec(authorization);
  return match?.[1] ?? null;
}

/**
 * Steps 3 and 4 of "Handling a web request" in SPECS.md, section "Entry points".
 * It tries each credential in the order of the conventions: an `Authorization: Bearer`
 * token for the resource `api`, then the session cookie. A request with an
 * `Authorization` header does not fall back to the cookie, and it needs no `Origin` check.
 *
 * When the session extends, identity gives a new session cookie. This function puts
 * it on the reply, so the browser keeps the cookie as long as the session row.
 * @throws {ZelkovaError} `unauthenticated` without a valid credential, and
 *   `permission_denied` with `details.reason = 'origin'` for a cookie write from a
 *   different origin. A token of a suspended account gives `permission_denied` with
 *   `details.reason = 'suspended'`.
 */
export async function authenticate(
  authenticator: Pick<Authenticator, 'session' | 'bearer'>,
  origins: ReadonlySet<string>,
  request: FastifyRequest,
  reply: Pick<FastifyReply, 'header'>,
): Promise<Caller> {
  const authorization = request.headers.authorization;
  if (authorization !== undefined) {
    const token = bearerTokenOf(authorization);
    if (token === null || token.startsWith(ADAPTER_CREDENTIAL_PREFIX)) {
      throw new ZelkovaError('unauthenticated', 'This version of Zelkova accepts an OAuth access token or the session cookie.', {
        reason: 'unsupported_credential',
      });
    }
    // A browser does not send this header by itself, so a bearer request needs no CSRF check.
    return authenticator.bearer(token, 'api');
  }
  const responseHeaders = new Headers();
  const caller = await authenticator.session(webHeaders(request), responseHeaders);
  if (caller === null) throw new ZelkovaError('unauthenticated', 'The request has no valid credential.');
  // The session row has the new expiry already, so the reply sends the cookie also
  // when a later step refuses the request.
  const cookies = responseHeaders.getSetCookie();
  if (cookies.length > 0) reply.header('set-cookie', cookies);
  if (!SAFE_METHODS.has(request.method) && !originAllowed(origins, request.headers.origin)) {
    throw new ZelkovaError('permission_denied', 'The request comes from an origin that may not use the session cookie.', {
      reason: 'origin',
    });
  }
  return caller;
}

function originAllowed(origins: ReadonlySet<string>, origin: string | undefined): boolean {
  if (origin === undefined) return false;
  try {
    return origins.has(new URL(origin).origin);
  } catch {
    return false;
  }
}

/**
 * Refuses a caller that did not sign in with a session. Routes that need `zelkova:`
 * permissions call it first.
 * @throws {ZelkovaError} `permission_denied` with `details.reason = 'session_required'`.
 */
export function requireSession(caller: Caller): void {
  if (caller.via.kind !== 'session') {
    throw new ZelkovaError('permission_denied', 'This endpoint needs a caller that signed in with a session.', {
      reason: 'session_required',
    });
  }
}
