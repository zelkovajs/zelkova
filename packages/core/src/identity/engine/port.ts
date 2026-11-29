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
