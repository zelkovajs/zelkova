import { createHash } from 'node:crypto';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import type { Database } from './database.js';

/**
 * Hashes a lock name, such as `zelkova.migrate`, to the 64-bit key of a PostgreSQL
 * advisory lock. The key is the first 8 bytes of the SHA-256 of the name, read as a
 * signed big-endian integer. Each instance computes the same key.
 *
 * The result is a decimal string, because a JavaScript number cannot hold each
 * 64-bit value. Cast the parameter to `bigint` in SQL.
 */
export function advisoryLockKey(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest().readBigInt64BE(0).toString();
}

/** A session advisory lock that `tryHoldAdvisoryLock` took. */
export interface HeldLock {
  /**
   * Releases the lock, and gives its connection back to the pool. After the loss of
   * the lock, it only gives the connection back.
   */
  release(): Promise<void>;
  /**
   * Runs a query on the connection of the lock. Only the end of the session or an
   * unlock releases a session lock, and only `release` unlocks. So a live connection
   * still holds the lock.
   * @returns `false` if the connection failed. PostgreSQL then released the lock, and
   * the call gives the connection back to the pool.
   */
  check(): Promise<boolean>;
}

/**
 * Takes the session advisory lock `name` with `pg_try_advisory_lock`, and does not
 * wait. The lock holds one connection of the pool until `release`. A session lock
 * needs a direct connection, so `ZELKOVA_DATABASE_URL` must name a direct connection.
 * @returns `null` if a different session holds the lock.
 */
export async function tryHoldAdvisoryLock(db: Kysely<Database>, name: string): Promise<HeldLock | null> {
  const key = advisoryLockKey(name);
  let free!: () => void;
  const freed = new Promise<void>((resolve) => {
    free = resolve;
  });
  let lost = false;
  return new Promise<HeldLock | null>((resolve, reject) => {
    const held: Promise<void> = db.connection().execute(async (conn) => {
      const { rows } = await sql<{ locked: boolean }>`select pg_try_advisory_lock(${key}::bigint) as locked`.execute(conn);
      if (rows[0]?.locked !== true) {
        resolve(null);
        return;
      }
      resolve({
        async release() {
          free();
          await held;
        },
        async check() {
          if (lost) return false;
          try {
            await sql`select 1`.execute(conn);
            return true;
          } catch {
            lost = true;
            free();
            // The connection failed, so its end can fail too. The lock is gone in both cases.
            await held.catch(() => {});
            return false;
          }
        },
      });
      await freed;
      if (!lost) await sql`select pg_advisory_unlock(${key}::bigint)`.execute(conn);
    });
    // Before the lock exists, a failure rejects the call. After it, `release` reports it.
    held.catch(reject);
  });
}
