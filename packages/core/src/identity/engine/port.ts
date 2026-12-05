import type { AccountId } from '../../contracts/index.js';

/**
 * The internal port of identity to its sign-in library. Only the files in this
 * directory import Better Auth, so a different library needs a new adapter here
 * and no change elsewhere.
 */
export interface AuthEngine {
  /** Serves the paths under `/auth/`. */
  handler(request: Request): Promise<Response>;
  /**
   * The account of the session cookie in the headers, or null without a valid session.
   * When the engine extends the session, `setCookies` holds the new `Set-Cookie` values.
   */
  sessionAccount(headers: Headers): Promise<SessionAccount | null>;
  /**
   * Checks a JWT access token: the signature against `auth_jwks`, the issuer, the
   * audience, and the expiry with 60 seconds of leeway. Resolves null for a token that
   * fails a check, also for an opaque token.
   */
  verifyAccessToken(token: string, audience: string): Promise<VerifiedAccessToken | null>;
  /**
   * Creates a confidential OAuth client with only the `client_credentials` grant, for the
   * resource `<publicUrl>/v1`, as the administrator `actorId`. The engine stores only the
   * hash of the secret, so the result is the one copy of the secret. The caller checks
   * the permissions of the administrator first.
   */
  createServiceClient(actorId: AccountId, name: string): Promise<{ clientId: string; clientSecret: string }>;
}

/** The claims of a valid access token that identity reads. */
export interface VerifiedAccessToken {
  /** `sub`: the account ID. For a token of client credentials, the client ID. */
  subject: string;
  /** `azp`: the client ID of the OAuth client. */
  clientId: string;
}

export interface SessionAccount {
  accountId: AccountId;
  /** The `Set-Cookie` values for the response. The list is empty when the session did not change. */
  setCookies: readonly string[];
}

/**
 * The fetch transport of the Client ID Metadata Documents of OAuth clients. The default
 * transport accepts only a public HTTPS client ID. A test gives a transport that
 * answers a client ID on a `.test` host in process.
 */
export type ClientMetadataFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
