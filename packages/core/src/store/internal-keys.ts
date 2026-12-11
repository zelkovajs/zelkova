import { randomBytes } from 'node:crypto';

import type { Kysely } from 'kysely';

import { ZelkovaError } from '../contracts/index.js';

import type { Database } from './database.js';
import type { Crypto, EncContext, InternalKeys, SystemStore } from './types.js';

function keyContext(name: string): EncContext {
  return { table: 'internal_keys', column: 'key_enc', rowId: name };
}

/**
 * The keys that Zelkova makes for itself, such as `identity.auth-secret`. The table
 * `internal_keys` keeps each one, encrypted with the data keys. No API lists, replaces
 * or deletes a key.
 */
export function createInternalKeys(db: Kysely<Database>, crypto: Crypto): InternalKeys {
  return {
    async create(name) {
      const exists = await db.selectFrom('internal_keys').select('name').where('name', '=', name).executeTakeFirst();
      if (exists !== undefined) return;
      const keyEnc = await crypto.encrypt(randomBytes(32).toString('base64'), keyContext(name));
      await db
        .insertInto('internal_keys')
        .values({ name, key_enc: keyEnc })
        .onConflict((oc) => oc.column('name').doNothing())
        .execute();
    },

    async use(name) {
      const row = await db.selectFrom('internal_keys').select('key_enc').where('name', '=', name).executeTakeFirst();
      if (row === undefined) {
        throw new ZelkovaError('not_found', `The internal key "${name}" does not exist. Run zelkova migrate.`, { key: name });
      }
      return crypto.decrypt<string>(Buffer.from(row.key_enc), keyContext(name));
    },
  };
}

/**
 * The upgrade hook of the system store. It copies each row of the kind `internal` from
 * the table `secrets` of v0.8.0 to `internal_keys`, with the same value. So each session,
 * each TOTP secret and each idempotency hash stays valid. It does not copy or delete a
 * row of each other kind: old instances still read the table during a rolling restart.
 */
export async function copyInternalSecrets(store: Pick<SystemStore, 'db' | 'crypto'>): Promise<void> {
  // A name in `internal_keys` stays as it is. So the hook reads no row that it does not copy, such as a row
  // that a lost data key encrypts after `zelkova keys reset`.
  const rows = await store.db
    .selectFrom('secrets')
    .select(['name', 'value_enc'])
    .where('kind', '=', 'internal')
    .where('name', 'not in', store.db.selectFrom('internal_keys').select('name'))
    .execute();
  for (const row of rows) {
    const value = await store.crypto.decrypt<string>(Buffer.from(row.value_enc), { table: 'secrets', column: 'value_enc', rowId: row.name });
    const keyEnc = await store.crypto.encrypt(value, keyContext(row.name));
    await store.db
      .insertInto('internal_keys')
      .values({ name: row.name, key_enc: keyEnc })
      .onConflict((oc) => oc.column('name').doNothing())
      .execute();
  }
}
