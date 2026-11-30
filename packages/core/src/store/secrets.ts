import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import { ZelkovaError, isSecretName } from '../contracts/index.js';
import type { AccountId, Clock, LogEntry } from '../contracts/index.js';

import type { Database, Transaction } from './database.js';
import type { Crypto, EncContext, SecretInfo, SecretKind, SecretStore, StoreContribution } from './types.js';

/** The channel of the `NOTIFY` that `put` and `delete` send. */
export const SECRETS_CHANNEL = 'zelkova_secrets';

const SECRET_KINDS: readonly SecretKind[] = ['connection', 'model', 'adapter', 'internal'];

/**
 * The part of the logger that the secret store needs. The logger of `@zelkovajs/logger`
 * satisfies it. The store and the logger need each other, so the application gives the
 * logger to the store after both exist, through `OpenSystemStore.attachLogger`.
 */
export interface AdminLogWriter {
  writeInTx(tx: Transaction, entry: Omit<LogEntry, 'id' | 'at'>): Promise<void>;
}

export interface SecretStoreOptions {
  db: Kysely<Database>;
  crypto: Crypto;
  clock: Clock;
  cacheTtlMs: number;
  contributions: readonly StoreContribution[];
  logger: () => AdminLogWriter | null;
}

/** The secret store, plus the methods that the notification listener calls. */
export interface SecretStoreInternals extends SecretStore {
  /** Removes one name from the cache. The listener calls it for each notification. */
  forget(name: string): void;
  /**
   * Removes each name from the cache. A read that started before this call does not put
   * its value in the cache. The listener calls it when it connects again after a loss.
   */
  forgetAll(): void;
  /** Turns the cache on or off. Without a listener, a cached value can be stale, so the cache stays off. */
  setCacheEnabled(enabled: boolean): void;
}

function secretContext(name: string): EncContext {
  return { table: 'secrets', column: 'value_enc', rowId: name };
}

export function createSecretStore(options: SecretStoreOptions): SecretStoreInternals {
  const { db, crypto, clock } = options;
  const cache = new Map<string, { value: string; expiresAt: number }>();
  // A notification can arrive while `use` reads a row. The version of a name then
  // changes, and `use` does not put the old value in the cache.
  const versions = new Map<string, number>();
  // `forgetAll` changes the generation, so a read that started before it does not fill the cache.
  let generation = 0;
  let cacheEnabled = false;

  const forget = (name: string): void => {
    cache.delete(name);
    versions.set(name, (versions.get(name) ?? 0) + 1);
  };

  const forgetAll = (): void => {
    cache.clear();
    generation += 1;
  };

  const requireLogger = (): AdminLogWriter => {
    const logger = options.logger();
    if (logger === null) {
      throw new ZelkovaError('internal', 'The secret store has no logger. Call attachLogger before put or delete.');
    }
    return logger;
  };

  const referencesTo = (name: string): string[] => {
    const users: string[] = [];
    for (const contribution of options.contributions) {
      users.push(...(contribution.secretReferences?.()[name] ?? []));
    }
    return [...new Set(users)].sort();
  };

  // `use` and `delete` accept any name that is not empty. A row from before the name
  // rule can have a name that does not match it, and these paths must still reach it.
  const checkName = (name: string): void => {
    if (typeof name !== 'string' || name === '') {
      throw new ZelkovaError('invalid_input', 'A secret needs a name.');
    }
  };

  // `put` applies the name rule of the configuration check, so each stored name is a
  // name that a configuration can give.
  const checkNewName = (name: string): void => {
    checkName(name);
    if (!isSecretName(name)) {
      throw new ZelkovaError(
        'invalid_input',
        `The secret name "${name}" is not valid. A secret name has one or more parts with a dot between them. ` +
          'Each part starts with a lowercase letter, holds only lowercase letters, digits, "_" and "-", ' +
          'and has 63 characters or fewer.',
        { secret: name },
      );
    }
  };

  return {
    forget,
    forgetAll,
    setCacheEnabled(enabled) {
      cacheEnabled = enabled;
      if (!enabled) forgetAll();
    },

    async put(name, kind, value, actor) {
      checkNewName(name);
      if (!SECRET_KINDS.includes(kind)) {
        throw new ZelkovaError('invalid_input', `The secret kind "${String(kind)}" is not known.`, { kind });
      }
      if (typeof value !== 'string') {
        throw new ZelkovaError('invalid_input', 'A secret value must be a string.');
      }
      const logger = requireLogger();
      const valueEnc = await crypto.encrypt(value, secretContext(name));
      const now = clock.now();
      await db.transaction().execute(async (tx) => {
        await tx
          .insertInto('secrets')
          .values({ name, kind, value_enc: valueEnc, updated_at: now, updated_by: actor })
          .onConflict((oc) =>
            oc.column('name').doUpdateSet({ kind, value_enc: valueEnc, updated_at: now, updated_by: actor }),
          )
          .execute();
        await sql`select pg_notify(${SECRETS_CHANNEL}, ${name})`.execute(tx);
        await logger.writeInTx(tx, adminEntry('secret.put', name, kind, actor));
      });
      forget(name);
    },

    async use(name) {
      checkName(name);
      const cached = cache.get(name);
      if (cacheEnabled && cached !== undefined && cached.expiresAt > clock.now().getTime()) {
        return cached.value;
      }
      const version = versions.get(name) ?? 0;
      const started = generation;
      const row = await db.selectFrom('secrets').select('value_enc').where('name', '=', name).executeTakeFirst();
      if (row === undefined) {
        throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`, { secret: name });
      }
      const value = await crypto.decrypt<string>(Buffer.from(row.value_enc), secretContext(name));
      if (cacheEnabled && (versions.get(name) ?? 0) === version && generation === started) {
        cache.set(name, { value, expiresAt: clock.now().getTime() + options.cacheTtlMs });
      }
      return value;
    },

    async list(): Promise<SecretInfo[]> {
      const rows = await db
        .selectFrom('secrets')
        .select(['name', 'kind', 'updated_at', 'updated_by'])
        .orderBy('name')
        .execute();
      return rows.map((row) => ({
        name: row.name,
        kind: row.kind,
        usedBy: referencesTo(row.name),
        updatedAt: new Date(row.updated_at).toISOString(),
        updatedBy: row.updated_by as AccountId,
      }));
    },

    async delete(name, actor) {
      checkName(name);
      const usedBy = referencesTo(name);
      if (usedBy.length > 0) {
        throw new ZelkovaError('conflict', `The secret "${name}" is in use by ${usedBy.join(', ')}.`, {
          secret: name,
          usedBy,
        });
      }
      const logger = requireLogger();
      await db.transaction().execute(async (tx) => {
        const deleted = await tx.deleteFrom('secrets').where('name', '=', name).returning('kind').executeTakeFirst();
        if (deleted === undefined) {
          throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`, { secret: name });
        }
        await sql`select pg_notify(${SECRETS_CHANNEL}, ${name})`.execute(tx);
        await logger.writeInTx(tx, adminEntry('secret.delete', name, deleted.kind, actor));
      });
      forget(name);
    },
  };
}

/** The admin entry of a change to a secret. It holds the name and the actor, never the value. */
function adminEntry(action: string, name: string, kind: SecretKind, actor: AccountId): Omit<LogEntry, 'id' | 'at'> {
  return { kind: 'admin', accountId: actor, outcome: 'ok', meta: { action, secret: name, secretKind: kind } };
}
