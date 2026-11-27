import { randomBytes } from 'node:crypto';

import type { Kysely } from 'kysely';
import { monotonicFactory } from 'ulid';

import { ZelkovaError } from '@zelkovajs/contracts';
import type { Clock } from '@zelkovajs/contracts';

import type { DataKeyring } from './crypto.js';
import type { Database } from './database.js';
import type { MasterKeyProvider } from './types.js';

const UNIQUE_VIOLATION = '23505';

/**
 * Unwraps each data key into memory. If no active data key exists, creates the first
 * one. If two instances create it at the same time, the unique index keeps one, and
 * the other instance loads the key of the winner.
 * @throws {ZelkovaError} if the master key provider cannot unwrap a data key.
 */
export async function loadDataKeys(db: Kysely<Database>, provider: MasterKeyProvider, clock: Clock): Promise<DataKeyring> {
  let keyring = await unwrapAll(db, provider);
  if (keyring !== null) return keyring;

  const dataKey = randomBytes(32);
  const id = `dk_${monotonicFactory()(clock.now().getTime())}`;
  try {
    await db
      .insertInto('data_keys')
      .values({
        id,
        wrapped_key: await provider.wrap(dataKey),
        master_key_provider: provider.id,
        master_key_ref: provider.keyRef,
        created_at: clock.now(),
      })
      .execute();
  } catch (error) {
    if ((error as { code?: unknown }).code !== UNIQUE_VIOLATION) throw error;
  }
  keyring = await unwrapAll(db, provider);
  if (keyring === null) {
    throw new ZelkovaError('internal', 'The store cannot find an active data key after it created one.');
  }
  return keyring;
}

async function unwrapAll(db: Kysely<Database>, provider: MasterKeyProvider): Promise<DataKeyring | null> {
  const rows = await db.selectFrom('data_keys').selectAll().orderBy('id').execute();
  const keys = new Map<string, Buffer>();
  let activeKeyId: string | null = null;
  for (const row of rows) {
    if (row.master_key_provider !== provider.id || row.master_key_ref !== provider.keyRef) {
      throw new ZelkovaError(
        'internal',
        `The data key ${row.id} uses the master key ${row.master_key_provider} ${row.master_key_ref}, ` +
          `but this instance has ${provider.id} ${provider.keyRef}. Use the same master key.`,
        { dataKey: row.id },
      );
    }
    keys.set(row.id, await provider.unwrap(Buffer.from(row.wrapped_key)));
    if (row.retired_at === null) activeKeyId = row.id;
  }
  return activeKeyId === null ? null : { activeKeyId, keys };
}
