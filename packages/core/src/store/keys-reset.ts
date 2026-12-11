import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { monotonicFactory } from 'ulid';

import { MIGRATE_ACTOR, ZelkovaError } from '../contracts/index.js';
import type { Clock, ErrorCode } from '../contracts/index.js';

import { createCrypto, decodeBlob } from './crypto.js';
import type { Database } from './database.js';
import type { AdminLogWriter } from './secrets.js';
import type { MasterKeyProvider } from './types.js';

/**
 * The error codes of a key service that a second try can change. With one of them, the
 * command cannot tell that a data key is lost, so it changes nothing.
 */
const UNSURE: ReadonlySet<ErrorCode> = new Set(['source_unavailable', 'rate_limited', 'timeout', 'unauthenticated']);

/** A data key that no master key can unwrap. */
export interface LostDataKey {
  id: string;
  masterKeyProvider: string;
  masterKeyRef: string;
  /** Why the data key is lost: the error of the key service, or a different master key. */
  reason: string;
}

/** The result of `checkDataKeys`. */
export interface DataKeyCheck {
  lost: LostDataKey[];
  /** Each data key that the given master key unwraps, by ID. */
  kept: Map<string, Buffer>;
  /** The ID of the active data key, or null if the database has none. */
  activeId: string | null;
  /** The name of each internal key that a lost data key encrypts. */
  internalKeys: string[];
}

/**
 * Gives the key provider of a data key that a different master key wraps, from the
 * provider ID and the key reference of its row. Null means that the command cannot make
 * the provider, for example for an `env` key that nobody gave.
 */
export type ProviderFor = (id: string, keyRef: string) => Promise<MasterKeyProvider | null>;

/**
 * The checks of `zelkova keys reset`. They change nothing.
 *
 * 1. The given master key wraps a new data key and unwraps it again.
 * 2. Each data key that is not lost yet goes to its own master key: the given key, or
 *    the key that `providerFor` gives. A data key that its master key unwraps is kept.
 * 3. An error that a second try can change, such as `source_unavailable`, stops the
 *    command. So is a data key that a different master key still unwraps: then
 *    `zelkova keys rewrap` is the command to use.
 * 4. A database where no data key is lost stops the command too.
 * @throws {ZelkovaError} if a check stops the command.
 */
export async function checkDataKeys(db: Kysely<Database>, provider: MasterKeyProvider, providerFor: ProviderFor): Promise<DataKeyCheck> {
  const given = `${provider.id} ${provider.keyRef}`;
  const probe = randomBytes(32);
  try {
    const back = await provider.unwrap(await provider.wrap(probe));
    const same = back.equals(probe);
    back.fill(0);
    if (!same) throw new ZelkovaError('internal', 'The master key gave a different data key back.');
  } catch (error) {
    throw new ZelkovaError(
      error instanceof ZelkovaError ? error.code : 'internal',
      `The master key ${given} cannot wrap and unwrap a new data key: ${(error as Error).message} The command changed nothing.`,
      { masterKeyProvider: provider.id, masterKeyRef: provider.keyRef },
      { cause: error },
    );
  } finally {
    probe.fill(0);
  }

  const rows = await db.selectFrom('data_keys').selectAll().where('lost_at', 'is', null).orderBy('id').execute();
  const check: DataKeyCheck = { lost: [], kept: new Map(), activeId: null, internalKeys: [] };
  const unsure: string[] = [];
  const usable: string[] = [];
  try {
    for (const row of rows) {
      if (row.retired_at === null) check.activeId = row.id;
      const owner = `${row.master_key_provider} ${row.master_key_ref}`;
      const lost = (reason: string): void => {
        check.lost.push({ id: row.id, masterKeyProvider: row.master_key_provider, masterKeyRef: row.master_key_ref, reason });
      };
      const own = row.master_key_provider === provider.id && row.master_key_ref === provider.keyRef;
      let unwrapper: MasterKeyProvider | null;
      try {
        unwrapper = own ? provider : await providerFor(row.master_key_provider, row.master_key_ref);
      } catch (error) {
        unsure.push(`${row.id} (${owner}): ${(error as Error).message}`);
        continue;
      }
      if (unwrapper === null) {
        lost(`A different master key wraps it, ${owner}, and the command cannot try that key.`);
        continue;
      }
      try {
        const key = await unwrapper.unwrap(Buffer.from(row.wrapped_key));
        if (own) {
          check.kept.set(row.id, key);
        } else {
          key.fill(0);
          usable.push(`${row.id} (${owner})`);
        }
      } catch (error) {
        const code = error instanceof ZelkovaError ? error.code : 'internal';
        if (UNSURE.has(code)) unsure.push(`${row.id} (${owner}): ${(error as Error).message}`);
        else lost((error as Error).message);
      }
    }

    if (unsure.length > 0) {
      throw new ZelkovaError(
        'source_unavailable',
        `The command cannot tell if these data keys are lost. Try again when the key service answers:\n  ${unsure.join('\n  ')}`,
        { source: 'key-service' },
      );
    }
    if (usable.length > 0) {
      throw new ZelkovaError(
        'conflict',
        `Their master keys still unwrap these data keys:\n  ${usable.join('\n  ')}\n` +
          'Use zelkova keys rewrap to move them to the new master key. The command changed nothing.',
        { reason: 'data_key_usable' },
      );
    }
    if (check.lost.length === 0) {
      throw new ZelkovaError(
        'conflict',
        `No data key is lost. The master key ${given} unwraps each data key. Start the instances with this master key.`,
        { reason: 'nothing_lost' },
      );
    }
  } catch (error) {
    for (const key of check.kept.values()) key.fill(0);
    throw error;
  }

  const lostIds = new Set(check.lost.map((key) => key.id));
  check.internalKeys = (await db.selectFrom('internal_keys').select(['name', 'key_enc']).orderBy('name').execute())
    .filter((row) => lostIds.has(decodeBlob(row.key_enc)?.keyId ?? ''))
    .map((row) => row.name);
  return check;
}

/** The result of `resetDataKeys`. */
export interface ResetDataKeysResult {
  /** The ID of the new active data key, or null if the active data key is not lost. */
  newDataKey: string | null;
  /** The name of each internal key that the call replaced. */
  internalKeys: string[];
}

/**
 * The change of `zelkova keys reset`, in one transaction. It locks `data_keys` against
 * writes, and marks each lost data key with `lost_at`. If the active data key is lost,
 * the given master key wraps a new active data key. Each internal key that a lost data
 * key encrypts gets new random bytes. The call writes one `keys.reset` admin entry.
 *
 * If a different process changed the data keys after the check, the call changes nothing.
 * @throws {ZelkovaError} `conflict` if the data keys changed after the check.
 */
export async function resetDataKeys(options: {
  db: Kysely<Database>;
  check: DataKeyCheck;
  provider: MasterKeyProvider;
  logger: AdminLogWriter;
  clock: Clock;
  /** The counts of the other changes of the command, for the admin entry. */
  meta: Record<string, number>;
}): Promise<ResetDataKeysResult> {
  const { db, check, provider, logger, clock } = options;
  const lostIds = check.lost.map((key) => key.id);
  const lost = new Set(lostIds);
  const now = clock.now();
  const activeLost = check.activeId === null || lost.has(check.activeId);
  const newKey = activeLost ? randomBytes(32) : null;
  try {
    const newRow =
      newKey === null
        ? null
        : { id: `dk_${monotonicFactory()(now.getTime())}`, wrapped: await provider.wrap(newKey) };
    return await db.transaction().execute(async (tx) => {
      await sql`lock table data_keys in exclusive mode`.execute(tx);
      const open = await tx.selectFrom('data_keys').select(['id', 'retired_at']).where('lost_at', 'is', null).orderBy('id').execute();
      const expected = [...lostIds, ...check.kept.keys()].sort();
      const active = open.find((row) => row.retired_at === null)?.id ?? null;
      if (open.map((row) => row.id).join(' ') !== expected.join(' ') || active !== check.activeId) {
        throw new ZelkovaError('conflict', 'The data keys changed while the command ran. The command changed nothing. Run it again.');
      }
      await tx
        .updateTable('data_keys')
        .set({ lost_at: now, retired_at: sql<Date>`coalesce(retired_at, ${now})` })
        .where('id', 'in', lostIds)
        .execute();
      if (newRow !== null) {
        await tx
          .insertInto('data_keys')
          .values({ id: newRow.id, wrapped_key: newRow.wrapped, master_key_provider: provider.id, master_key_ref: provider.keyRef, created_at: now })
          .execute();
      }

      const activeId = newRow?.id ?? (check.activeId as string);
      const activeKey = newKey ?? (check.kept.get(activeId) as Buffer);
      const crypto = createCrypto(
        { activeKey: () => ({ id: activeId, key: activeKey }), key: async () => null, close() {} },
        () => {},
      );
      const replaced: string[] = [];
      const rows = await tx.selectFrom('internal_keys').select(['name', 'key_enc']).orderBy('name').execute();
      for (const row of rows) {
        if (!lost.has(decodeBlob(row.key_enc)?.keyId ?? '')) continue;
        const keyEnc = await crypto.encrypt(randomBytes(32).toString('base64'), { table: 'internal_keys', column: 'key_enc', rowId: row.name });
        await tx.updateTable('internal_keys').set({ key_enc: keyEnc }).where('name', '=', row.name).execute();
        replaced.push(row.name);
      }

      await logger.writeInTx(tx, {
        kind: 'admin',
        accountId: MIGRATE_ACTOR,
        outcome: 'ok',
        meta: {
          action: 'keys.reset',
          lostDataKeys: lostIds.length,
          ...(newRow !== null ? { newDataKey: newRow.id } : {}),
          masterKeyProvider: provider.id,
          masterKeyRef: provider.keyRef,
          internalKeys: replaced.length,
          ...options.meta,
        },
      });
      return { newDataKey: newRow?.id ?? null, internalKeys: replaced };
    });
  } finally {
    newKey?.fill(0);
    for (const key of check.kept.values()) key.fill(0);
  }
}
