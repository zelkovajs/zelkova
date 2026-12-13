import { sql } from 'kysely';

import { advisoryLockKey } from '../store/index.js';
import type { Transaction } from '../store/index.js';

import type { IdentityDeps } from './deps.js';

/** The window of the limit: the failures of 15 minutes count. */
export const SIGN_IN_FAILURE_WINDOW_MS = 15 * 60_000;

/** How long the limit refuses sign-ins after the last failure that it counted. */
export const SIGN_IN_LOCK_MS = 15 * 60_000;

/**
 * The limit of failed sign-ins for one email. After `identity.signIn.maxFailures`
 * failures within 15 minutes, the limit refuses each sign-in for that email for
 * 15 minutes. A refused sign-in does not check the password, so it is not a failure.
 *
 * Each password check reserves an attempt before it starts. The reservation counts as
 * a failure until the check releases it. So parallel requests cannot check more than
 * `identity.signIn.maxFailures` passwords, also on two instances with one database.
 */
export interface SignInLimit {
  /**
   * Reserves one password check for this email. Returns null when the limit refuses
   * the email. Else the check counts as a failure until `release`.
   */
  reserve(email: string): Promise<SignInAttempt | null>;
}

export interface SignInAttempt {
  /** Removes the reservation. Call it when the check finds no wrong password. */
  release(): Promise<void>;
}

export function createSignInLimit(deps: IdentityDeps): SignInLimit {
  const max = deps.settings.signInMaxFailures;
  // A lock starts from a failure at most 15 minutes ago, and its window reaches back
  // 15 more minutes. Older rows cannot change the answer.
  const horizonMs = SIGN_IN_FAILURE_WINDOW_MS + SIGN_IN_LOCK_MS;

  /** Tells if the failures of this email lock it at `now`. */
  const locked = async (tx: Transaction, email: string, now: number): Promise<boolean> => {
    const rows = await tx
      .selectFrom('sign_in_failures')
      .select('failed_at')
      .where('email', '=', email)
      .where('failed_at', '>', new Date(now - horizonMs))
      .orderBy('failed_at')
      .execute();
    const times = rows.map((r) => new Date(r.failed_at).getTime());
    // `times[i]` is the failure that reached the limit when the failure `max - 1`
    // places before it is less than 15 minutes older.
    for (let i = max - 1; i < times.length; i++) {
      const last = times[i] as number;
      const first = times[i - (max - 1)] as number;
      if (last - first < SIGN_IN_FAILURE_WINDOW_MS && last + SIGN_IN_LOCK_MS > now) return true;
    }
    return false;
  };

  return {
    reserve(email) {
      return deps.store.transaction(async (tx) => {
        // The lock puts the requests for one email in a queue, on each instance. So
        // each request reads the reservations of the requests before it.
        await sql`select pg_advisory_xact_lock(${advisoryLockKey(`zelkova.identity.sign-in.${email}`)}::bigint)`.execute(tx);
        const now = deps.clock.now();
        if (await locked(tx, email, now.getTime())) return null;
        const { id } = await tx
          .insertInto('sign_in_failures')
          .values({ email, failed_at: now })
          .returning('id')
          .executeTakeFirstOrThrow();
        await tx
          .deleteFrom('sign_in_failures')
          .where('email', '=', email)
          .where('failed_at', '<=', new Date(now.getTime() - horizonMs))
          .execute();
        return {
          async release() {
            await deps.store.db.deleteFrom('sign_in_failures').where('id', '=', id).execute();
          },
        };
      });
    },
  };
}
