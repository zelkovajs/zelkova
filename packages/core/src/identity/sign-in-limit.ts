import type { IdentityDeps } from './deps.js';

/** The window of the limit: the failures of 15 minutes count. */
export const SIGN_IN_FAILURE_WINDOW_MS = 15 * 60_000;

/** How long the limit refuses sign-ins after the last failure that it counted. */
export const SIGN_IN_LOCK_MS = 15 * 60_000;

/**
 * The limit of failed sign-ins for one email. After `identity.signIn.maxFailures`
 * failures within 15 minutes, the limit refuses each sign-in for that email for
 * 15 minutes. A refused sign-in does not check the password, so it is not a failure.
 */
export interface SignInLimit {
  /** Returns the time until which sign-ins for this email are refused, or null. */
  lockedUntil(email: string): Promise<Date | null>;
  recordFailure(email: string): Promise<void>;
}

export function createSignInLimit(deps: IdentityDeps): SignInLimit {
  const { db } = deps.store;
  const max = deps.settings.signInMaxFailures;
  // A lock starts from a failure at most 15 minutes ago, and its window reaches back
  // 15 more minutes. Older rows cannot change the answer.
  const horizonMs = SIGN_IN_FAILURE_WINDOW_MS + SIGN_IN_LOCK_MS;

  return {
    async lockedUntil(email) {
      const now = deps.clock.now().getTime();
      const rows = await db
        .selectFrom('sign_in_failures')
        .select('failed_at')
        .where('email', '=', email)
        .where('failed_at', '>', new Date(now - horizonMs))
        .orderBy('failed_at')
        .execute();
      const times = rows.map((r) => new Date(r.failed_at).getTime());
      let until: number | null = null;
      // `times[i]` is the failure that reached the limit when the failure `max - 1`
      // places before it is less than 15 minutes older.
      for (let i = max - 1; i < times.length; i++) {
        const last = times[i] as number;
        const first = times[i - (max - 1)] as number;
        if (last - first < SIGN_IN_FAILURE_WINDOW_MS && last + SIGN_IN_LOCK_MS > now) {
          until = Math.max(until ?? 0, last + SIGN_IN_LOCK_MS);
        }
      }
      return until === null ? null : new Date(until);
    },

    async recordFailure(email) {
      const now = deps.clock.now();
      await db.insertInto('sign_in_failures').values({ email, failed_at: now }).execute();
      await db
        .deleteFrom('sign_in_failures')
        .where('email', '=', email)
        .where('failed_at', '<=', new Date(now.getTime() - horizonMs))
        .execute();
    },
  };
}
