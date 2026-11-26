import type { AccountId } from '@zelkovajs/contracts';

/**
 * The internal port of identity to its sign-in library. Only the files in this
 * directory import Better Auth, so a different library needs a new adapter here
 * and no change elsewhere.
 */
export interface AuthEngine {
  /** Serves the paths under `/auth/`. */
  handler(request: Request): Promise<Response>;
  /** The account of the session cookie in the headers, or null without a valid session. */
  sessionAccount(headers: Headers): Promise<AccountId | null>;
}
