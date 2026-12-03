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
