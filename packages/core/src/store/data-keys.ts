import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { monotonicFactory } from 'ulid';

import { MIGRATE_ACTOR, ZelkovaError } from '../contracts/index.js';
import type { Clock, LogEntry } from '../contracts/index.js';

import type { DataKeyring } from './crypto.js';
import type { Database } from './database.js';
import type { AdminLogWriter } from './secrets.js';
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

/** The result of `rewrapDataKeys`. */
export interface RewrapResult {
  /** The IDs of the data keys that the new master key now wraps. */
  rewrapped: string[];
  /** The IDs of the data keys that the new master key wrapped before this call. */
  alreadyRewrapped: string[];
}

/**
 * Unwraps each data key with the old master key, and wraps it with the new one. The
 * function changes only the `data_keys` table. No encrypted row changes, because each
 * blob names its data key, and the data key stays the same.
 *
 * The function runs in one transaction, and it locks `data_keys` against writes first.
 * If a step fails, the transaction rolls back, and each data key stays as it was. A
 * data key that the new master key wraps already stays as it is. So a second run
 * after a success changes nothing.
 *
 * If the call rewraps a data key, it writes one `keys.rewrap` admin entry in the same
 * transaction. A call that rewraps no data key changes nothing, so it writes no entry.
 * @throws {ZelkovaError} if the two master keys are the same, if a data key uses a
 *   third master key, or if a provider fails.
 */
export async function rewrapDataKeys(
  db: Kysely<Database>,
  oldProvider: MasterKeyProvider,
  newProvider: MasterKeyProvider,
  logger: AdminLogWriter,
): Promise<RewrapResult> {
  if (oldProvider.id === newProvider.id && oldProvider.keyRef === newProvider.keyRef) {
    throw new ZelkovaError(
      'invalid_input',
      `The new master key is the same as the old master key: ${oldProvider.id} ${oldProvider.keyRef}.`,
    );
  }
  const uses = (row: { master_key_provider: string; master_key_ref: string }, provider: MasterKeyProvider): boolean =>
    row.master_key_provider === provider.id && row.master_key_ref === provider.keyRef;

  return db.transaction().execute(async (tx) => {
    // An instance that creates the first data key, or a rotation, waits for the commit.
    // Reads of the data keys continue.
    await sql`lock table data_keys in exclusive mode`.execute(tx);
    const rows = await tx.selectFrom('data_keys').selectAll().orderBy('id').execute();
    const result: RewrapResult = { rewrapped: [], alreadyRewrapped: [] };
    for (const row of rows) {
      if (uses(row, newProvider)) {
        result.alreadyRewrapped.push(row.id);
        continue;
      }
      if (!uses(row, oldProvider)) {
        throw new ZelkovaError(
          'internal',
          `The data key ${row.id} uses the master key ${row.master_key_provider} ${row.master_key_ref}, ` +
            `but the old master key is ${oldProvider.id} ${oldProvider.keyRef}. Give the master key that wrapped it.`,
          { dataKey: row.id },
        );
      }
      const dataKey = await oldProvider.unwrap(Buffer.from(row.wrapped_key));
      try {
        const wrapped = await newProvider.wrap(dataKey);
        // The check catches a provider that cannot read its own output, before the old wrap is lost.
        const check = await newProvider.unwrap(wrapped);
        const same = check.equals(dataKey);
        check.fill(0);
        if (!same) {
          throw new ZelkovaError('internal', `The new master key gave a different data key back for ${row.id}.`, {
            dataKey: row.id,
          });
        }
        await tx
          .updateTable('data_keys')
          .set({ wrapped_key: wrapped, master_key_provider: newProvider.id, master_key_ref: newProvider.keyRef })
          .where('id', '=', row.id)
          .execute();
      } finally {
        dataKey.fill(0);
      }
      result.rewrapped.push(row.id);
    }
    if (result.rewrapped.length > 0) await logger.writeInTx(tx, rewrapEntry(oldProvider, newProvider, result));
    return result;
  });
}

/**
 * The admin entry of a rewrap. It holds the count of data keys and the provider and
 * the key reference of each master key, never key material. The command runs with no
 * account, as `zelkova migrate` does, so the actor is `MIGRATE_ACTOR`.
 */
function rewrapEntry(
  oldProvider: MasterKeyProvider,
  newProvider: MasterKeyProvider,
  result: RewrapResult,
): Omit<LogEntry, 'id' | 'at'> {
  return {
    kind: 'admin',
    accountId: MIGRATE_ACTOR,
    outcome: 'ok',
    meta: {
      action: 'keys.rewrap',
      dataKeys: result.rewrapped.length,
      alreadyRewrapped: result.alreadyRewrapped.length,
      oldMasterKeyProvider: oldProvider.id,
      oldMasterKeyRef: oldProvider.keyRef,
      newMasterKeyProvider: newProvider.id,
      newMasterKeyRef: newProvider.keyRef,
    },
  };
}
