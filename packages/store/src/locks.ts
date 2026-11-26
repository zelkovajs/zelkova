import { createHash } from 'node:crypto';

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
