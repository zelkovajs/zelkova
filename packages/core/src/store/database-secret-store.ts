import type { SecretReadResult, SecretStoreAdapter } from '@zelkovajs/adapter-kit/contracts';
import { sql } from 'kysely';
import type { Kysely, SqlBool } from 'kysely';

import { ZelkovaError, isSecretName, toZelkovaError } from '../contracts/index.js';
import type { AccountId, ErrorCode } from '../contracts/index.js';

import type { Database, Transaction } from './database.js';
import type { Crypto, EncContext } from './types.js';

/** The ID of the `database` secret store, the value of `ZELKOVA_SECRET_STORE`. */
export const DATABASE_SECRET_STORE = 'database';

/**
 * True for a row of `secrets` that is not an internal key of v0.8.0. A user row has the
 * kind `null`, or an old kind such as `model`.
 */
export const isUserRow = sql<SqlBool>`secrets.kind is distinct from 'internal'`;

/** The context of `secrets.value_enc`, as in v0.8.0. So a value of v0.8.0 is a value of this store. */
export function secretValueContext(name: string): EncContext {
  return { table: 'secrets', column: 'value_enc', rowId: name };
}

/**
 * The `database` secret store. The adapter kit does not export it, so each store of a
 * package stays read only. Only `SecretStore.put` calls `write`.
 */
export interface DatabaseSecretStore extends SecretStoreAdapter {
  readonly id: typeof DATABASE_SECRET_STORE;
  /**
   * Encrypts the value into `secrets`, in the transaction of the put.
   * @throws {ZelkovaError} `conflict` if the row of the name has the kind `internal`. Then nothing changes.
   */
  write(tx: Transaction, row: { name: string; value: string; at: Date; actor: AccountId }): Promise<void>;
}

/** True for the `database` store of the core. */
export function isDatabaseSecretStore(adapter: SecretStoreAdapter | undefined): adapter is DatabaseSecretStore {
  return adapter?.id === DATABASE_SECRET_STORE && typeof (adapter as Partial<DatabaseSecretStore>).write === 'function';
}

/**
 * The `database` secret store. It keeps each value in `secrets.value_enc`, encrypted
 * with the data keys. A reference is the name of the secret.
 */
export function databaseSecretStore(db: Kysely<Database>, crypto: Crypto, now: () => Date): DatabaseSecretStore {
  let last: { state: 'ok' | 'unavailable' | 'unknown'; code: ErrorCode | null; at: string | null } = { state: 'unknown', code: null, at: null };

  /** Runs one query, and keeps its result for `status()`. A failed query gives `source_unavailable`. */
  const query = async <T>(fn: () => Promise<T>): Promise<T> => {
    const at = now().toISOString();
    try {
      const result = await fn();
      last = { state: 'ok', code: null, at };
      return result;
    } catch (error) {
      last = { state: 'unavailable', code: 'source_unavailable', at };
      throw new ZelkovaError('source_unavailable', 'The database secret store cannot read the table secrets.', { source: 'system-store' }, { cause: error });
    }
  };

  return {
    id: DATABASE_SECRET_STORE,

    validate(ref) {
      if (typeof ref !== 'string' || !isSecretName(ref)) {
        throw new ZelkovaError(
          'invalid_input',
          'A reference of the database secret store is the name of the secret. Put the value again with the database store.',
          { ref },
        );
      }
    },

    async read(refs) {
      const result = new Map<string, SecretReadResult>();
      if (refs.length === 0) return result;
      const rows = await query(() =>
        db.selectFrom('secrets').select(['name', 'value_enc']).where('name', 'in', [...refs]).where(isUserRow).execute(),
      );
      const found = new Map(rows.map((row) => [row.name, row.value_enc]));
      for (const ref of refs) {
        const valueEnc = found.get(ref);
        if (valueEnc === undefined) {
          result.set(ref, { error: new ZelkovaError('not_found', `The database secret store holds no value for ${ref}.`, { ref }) });
          continue;
        }
        try {
          // A lost data key gives `non_retryable` with `details.reason = 'data_key_lost'`, for this name only.
          result.set(ref, { value: await crypto.decrypt<string>(Buffer.from(valueEnc), secretValueContext(ref)) });
        } catch (error) {
          result.set(ref, { error: toZelkovaError(error) });
        }
      }
      return result;
    },

    async revision() {
      // A hash of each name and `updated_at`, so each write and each delete changes it.
      const { rows } = await query(() =>
        sql<{ revision: string }>`
          select coalesce(md5(string_agg(name || '|' || updated_at::text, ',' order by name)), '') as revision
          from secrets where ${isUserRow}`.execute(db),
      );
      return rows[0]?.revision ?? '';
    },

    status: () => last,

    async write(tx, row) {
      const valueEnc = await crypto.encrypt(row.value, secretValueContext(row.name));
      const written = await tx
        .insertInto('secrets')
        .values({ name: row.name, value_enc: valueEnc, updated_at: row.at, updated_by: row.actor })
        .onConflict((oc) =>
          oc
            .column('name')
            .doUpdateSet({ value_enc: valueEnc, updated_at: row.at, updated_by: row.actor })
            .where(isUserRow),
        )
        .returning('name')
        .executeTakeFirst();
      if (written === undefined) {
        throw new ZelkovaError('conflict', `The name "${row.name}" belongs to an internal key of Zelkova. Use a different name.`, {
          secret: row.name,
        });
      }
    },
  };
}
