import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { monotonicFactory } from 'ulid';

import { MIGRATE_ACTOR, ZelkovaError, writeLine } from '../contracts/index.js';
import type { Clock, LogEntry, OutputLine } from '../contracts/index.js';

import type { DataKeyring } from './crypto.js';
import type { Database } from './database.js';
import type { AdminLogWriter } from './secrets.js';
import type { MasterKeyProvider } from './types.js';

const UNIQUE_VIOLATION = '23505';

/** An instance reads the ID of the active data key at most once in this time. */
export const DATA_KEY_CHECK_INTERVAL_MS = 60_000;

type DataKeyRow = {
  id: string;
  wrapped_key: Buffer;
  master_key_provider: string;
  master_key_ref: string;
  retired_at: Date | null;
  lost_at: Date | null;
};

/** The data keys that startup unwrapped, and the IDs of the data keys that `zelkova keys reset` marked lost. */
interface LoadedKeys {
  activeKeyId: string;
  activeCreatedAt: Date;
  keys: Map<string, Buffer>;
  lost: Set<string>;
}

export interface DataKeyringOptions {
  db: Kysely<Database>;
  provider: MasterKeyProvider;
  clock: Clock;
  out: OutputLine;
  /** The age of an active data key that makes the instance rotate it: `store.dataKeyRotation`. */
  rotationMs: number;
  /** The logger for the `keys.rotate` admin entry. Without a logger, the rotation waits. */
  logger: () => AdminLogWriter | null;
}

/**
 * Unwraps each data key into memory, and gives the keyring of the store. If no active
 * data key exists, creates the first one. If two instances create it at the same time,
 * the unique index keeps one, and the other instance loads the key of the winner.
 *
 * An encryption starts a check, at most once a minute. The check reads the ID of the
 * active data key, and loads a new active key. It rotates an active key older than
 * `rotationMs`. Each encryption until the check ends uses the key in memory. If the
 * check fails, for example because the key service is not reachable, the keyring
 * tries again after a minute.
 * @throws {ZelkovaError} if the master key provider cannot unwrap a data key.
 */
export async function openDataKeyring(options: DataKeyringOptions): Promise<DataKeyring> {
  const { db, provider, clock, out } = options;
  const loaded = await loadDataKeys(db, provider, clock);
  const { keys, lost } = loaded;
  let activeId = loaded.activeKeyId;
  // Startup read the active key just now. So the first check waits a minute, unless that key is due.
  const startedAt = clock.now().getTime();
  let nextCheckAt =
    startedAt - loaded.activeCreatedAt.getTime() >= options.rotationMs ? Number.NEGATIVE_INFINITY : startedAt + DATA_KEY_CHECK_INTERVAL_MS;
  let checking: Promise<void> | null = null;
  let closed = false;
  const loading = new Map<string, Promise<Buffer | null | 'lost'>>();
  const newId = monotonicFactory();

  const key = (id: string): Promise<Buffer | null | 'lost'> => {
    const known = keys.get(id);
    if (known !== undefined) return Promise.resolve(known);
    if (lost.has(id)) return Promise.resolve('lost');
    let pending = loading.get(id);
    if (pending === undefined) {
      pending = (async () => {
        const row = await db.selectFrom('data_keys').selectAll().where('id', '=', id).executeTakeFirst();
        if (row === undefined) return null;
        if (row.lost_at != null) {
          lost.add(id);
          return 'lost' as const;
        }
        assertSameMasterKey(row, provider);
        const unwrapped = await unwrapFromService(provider, row);
        keys.set(id, unwrapped);
        return unwrapped;
      })().finally(() => loading.delete(id));
      loading.set(id, pending);
    }
    return pending;
  };

  /** Uses the active data key of the database for new writes. Returns the row, or null. */
  const adoptActive = async (): Promise<{ id: string; created_at: Date; ownMasterKey: boolean } | null> => {
    const row = await db
      .selectFrom('data_keys')
      .select(['id', 'created_at', 'master_key_provider', 'master_key_ref'])
      .where('retired_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined || !Buffer.isBuffer(await key(row.id))) return null;
    activeId = row.id;
    const ownMasterKey = row.master_key_provider === provider.id && row.master_key_ref === provider.keyRef;
    return { id: row.id, created_at: new Date(row.created_at), ownMasterKey };
  };

  /**
   * Makes a new data key, and retires the old one in the same transaction. The update
   * changes the old row only while it is active and this master key wraps it. So if a
   * different instance rotated first, or a rewrap changed the master key, the update
   * changes no row. Then this instance loads the active key of the database.
   */
  const rotate = async (oldId: string): Promise<void> => {
    const logger = options.logger();
    if (logger === null) return;
    const dataKey = randomBytes(32);
    const now = clock.now();
    const id = `dk_${newId(now.getTime())}`;
    const wrapped = await provider.wrap(dataKey);
    const rotated = await db.transaction().execute(async (tx) => {
      const retired = await tx
        .updateTable('data_keys')
        .set({ retired_at: now })
        .where('id', '=', oldId)
        .where('retired_at', 'is', null)
        .where('master_key_provider', '=', provider.id)
        .where('master_key_ref', '=', provider.keyRef)
        .executeTakeFirst();
      if (retired.numUpdatedRows === 0n) return false;
      await tx
        .insertInto('data_keys')
        .values({ id, wrapped_key: wrapped, master_key_provider: provider.id, master_key_ref: provider.keyRef, created_at: now })
        .execute();
      await logger.writeInTx(tx, rotateEntry(oldId, id, provider));
      return true;
    });
    if (!rotated) {
      dataKey.fill(0);
      await adoptActive();
      return;
    }
    keys.set(id, dataKey);
    activeId = id;
  };

  const check = async (): Promise<void> => {
    const active = await adoptActive();
    if (active === null || clock.now().getTime() - active.created_at.getTime() < options.rotationMs) return;
    // After a rewrap, a different master key wraps the active key. An instance with the
    // old master key does not rotate until it restarts with the new one.
    if (!active.ownMasterKey) return;
    await rotate(active.id);
  };

  return {
    key,
    activeKey() {
      const now = clock.now().getTime();
      // The check runs in the background, and the encryption uses the key in memory. A
      // caller can encrypt inside a transaction, and the check needs a different
      // connection. On a database with one connection, a wait would never end.
      if (!closed && checking === null && now >= nextCheckAt) {
        nextCheckAt = now + DATA_KEY_CHECK_INTERVAL_MS;
        checking = check()
          .catch((error: unknown) => {
            if (closed) return;
            writeLine(out, 'store', 'warn', 'The store cannot check or rotate the data key. It encrypts with the data key that it has.', {
              dataKey: activeId,
              error: (error as Error).message,
            });
          })
          .finally(() => {
            checking = null;
          });
      }
      return { id: activeId, key: keys.get(activeId) as Buffer };
    },
    close() {
      closed = true;
    },
  };
}

/**
 * Unwraps one data key after startup. A failure of the key service becomes
 * `source_unavailable` with `details.source = 'key-service'`, so the step retries.
 */
async function unwrapFromService(provider: MasterKeyProvider, row: DataKeyRow): Promise<Buffer> {
  try {
    return await provider.unwrap(Buffer.from(row.wrapped_key));
  } catch (error) {
    if (error instanceof ZelkovaError && error.code !== 'source_unavailable') throw error;
    throw new ZelkovaError(
      'source_unavailable',
      `The key service cannot unwrap the data key ${row.id}.`,
      { source: 'key-service', dataKey: row.id },
      { cause: error },
    );
  }
}

/**
 * The admin entry of a rotation. It holds the IDs of the two data keys and the provider
 * and the key reference of the master key, never key material. No account starts a
 * rotation, so the actor is `MIGRATE_ACTOR`.
 */
function rotateEntry(oldId: string, newId: string, provider: MasterKeyProvider): Omit<LogEntry, 'id' | 'at'> {
  return {
    kind: 'admin',
    accountId: MIGRATE_ACTOR,
    outcome: 'ok',
    meta: {
      action: 'keys.rotate',
      oldDataKey: oldId,
      newDataKey: newId,
      masterKeyProvider: provider.id,
      masterKeyRef: provider.keyRef,
    },
  };
}

async function loadDataKeys(db: Kysely<Database>, provider: MasterKeyProvider, clock: Clock): Promise<LoadedKeys> {
  let loaded = await unwrapAll(db, provider);
  if (loaded !== null) return loaded;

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
  loaded = await unwrapAll(db, provider);
  if (loaded === null) {
    throw new ZelkovaError('internal', 'The store cannot find an active data key after it created one.');
  }
  return loaded;
}

function assertSameMasterKey(row: DataKeyRow, provider: MasterKeyProvider): void {
  if (row.master_key_provider !== provider.id || row.master_key_ref !== provider.keyRef) {
    throw new ZelkovaError(
      'internal',
      `The data key ${row.id} uses the master key ${row.master_key_provider} ${row.master_key_ref}, ` +
        `but this instance has ${provider.id} ${provider.keyRef}. Use the same master key.`,
      { dataKey: row.id },
    );
  }
}

/** Unwraps each data key that is not lost. A lost data key has no key, so the store skips it. */
async function unwrapAll(db: Kysely<Database>, provider: MasterKeyProvider): Promise<LoadedKeys | null> {
  const rows = await db.selectFrom('data_keys').selectAll().orderBy('id').execute();
  const keys = new Map<string, Buffer>();
  const lost = new Set<string>();
  let active: { id: string; created_at: Date } | null = null;
  for (const row of rows) {
    if (row.lost_at != null) {
      lost.add(row.id);
      continue;
    }
    assertSameMasterKey(row, provider);
    keys.set(row.id, await provider.unwrap(Buffer.from(row.wrapped_key)));
    if (row.retired_at === null) active = { id: row.id, created_at: new Date(row.created_at) };
  }
  return active === null ? null : { activeKeyId: active.id, activeCreatedAt: active.created_at, keys, lost };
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
 * A data key that `zelkova keys reset` marked lost has no key, so the call skips it.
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
    const rows = await tx.selectFrom('data_keys').selectAll().where('lost_at', 'is', null).orderBy('id').execute();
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
