import { createHash } from 'node:crypto';

import type { SecretStoreAdapter } from '@zelkovajs/adapter-kit/contracts';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import { ZelkovaError, isSecretName, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Clock, ErrorCode, LogEntry, OutputLine, Timer } from '../contracts/index.js';

import type { Database, Transaction } from './database.js';
import { isDatabaseSecretStore } from './database-secret-store.js';
import type { SecretInfo, SecretKind, SecretStore, StoreContribution } from './types.js';

/** The channel of the `NOTIFY` that `put`, `delete` and `reload` send. */
export const SECRETS_CHANNEL = 'zelkova_secrets';

/** The start of the payload of the `NOTIFY` of a reload. The ID of the instance follows it. */
const RELOAD_PREFIX = '*:';

const SECRET_KINDS: readonly SecretKind[] = ['connection', 'model', 'adapter'];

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
  /** The secret store adapter. Without it, the store reads no value. A command such as `zelkova migrate` gives none. */
  adapter: SecretStoreAdapter | undefined;
  clock: Clock;
  /** The time between two checks of the revision. */
  checkIntervalMs: number;
  /** The ID of this instance. A reload sends it, so this instance ignores its own reload. */
  instanceId: string;
  contributions: readonly StoreContribution[];
  logger: () => AdminLogWriter | null;
  out: OutputLine;
}

/** The secret store, plus the methods that the store and its notification listener call. */
export interface SecretStoreInternals extends SecretStore {
  /** Startup step 4: asks for the revision, then reads each reference. It never throws. */
  start(): Promise<void>;
  /** Handles one `NOTIFY zelkova_secrets`: a name, or a reload of a different instance. */
  notified(payload: string): void;
  /** Reads each reference again. The listener calls it after it connects again. */
  readAll(): Promise<void>;
  /** Stops the check. A read that runs then changes nothing. */
  close(): void;
}

/** The last read of one name on this instance. `reason` is `details.reason` of a failed read, such as `data_key_lost`. */
interface LastRead {
  at: string;
  code: ErrorCode | null;
  reason: string | null;
}

/** The code and `details.reason` of a failed read. */
function failureOf(error: unknown, at: string): LastRead {
  const mapped = toZelkovaError(error);
  const reason = mapped.details?.['reason'];
  return { at, code: mapped.code, reason: typeof reason === 'string' ? reason : null };
}

/** The SHA-256 of a value. The store compares it to find a changed value. */
function digestOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * The secret store of milestone 7. A secret store adapter holds each value: the
 * `database` store of the core, or a store outside Zelkova. The table `secret_refs`
 * keeps the name, the kind and the reference of each secret. The store keeps the last good value of each name in memory, and reads the
 * values again after a change, as SPECS.md, section "System store", part "The watch of
 * the secrets", states.
 */
export function createSecretStore(options: SecretStoreOptions): SecretStoreInternals {
  const { db, adapter, clock, out } = options;
  const values = new Map<string, { value: string; digest: string }>();
  const lastReads = new Map<string, LastRead>();
  const listeners = new Set<(name: string) => void>();
  // The row that the last put of this instance wrote, for each name. The listener of this
  // instance gets the NOTIFY of that put too, and the put reads the reference itself.
  const ownPuts = new Map<string, { ref: string; at: number }>();
  // The revision of the last read of each reference. `null` makes the next check read.
  let revision: string | null = null;
  // The store runs one read at a time. Otherwise the late answer of an earlier read can put an old value back.
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  let timer: Timer | undefined;

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const notify = (names: readonly string[]): void => {
    for (const name of names) {
      for (const listener of [...listeners]) {
        try {
          listener(name);
        } catch {
          // One listener must not stop the notice to the other listeners and names.
        }
      }
    }
  };

  /**
   * Reads the references of `rows` in one call, and keeps each good value. Returns the
   * names whose value changed or got its first value. A reference that `validate`
   * refuses, such as a reference of a different store, gets that error and no read.
   * @throws {ZelkovaError} for a failure of the whole call. The old values stay in use.
   */
  const readRows = async (all: readonly { name: string; ref: string }[]): Promise<string[]> => {
    if (adapter === undefined || all.length === 0 || closed) return [];
    const at = clock.now().toISOString();
    const rows: { name: string; ref: string }[] = [];
    for (const row of all) {
      try {
        adapter.validate(row.ref);
        rows.push(row);
      } catch (error) {
        lastReads.set(row.name, failureOf(error, at));
      }
    }
    if (rows.length === 0) return [];
    let results;
    try {
      results = await adapter.read([...new Set(rows.map((row) => row.ref))]);
    } catch (error) {
      const failure = failureOf(error, at);
      const code = failure.code;
      for (const row of rows) lastReads.set(row.name, failure);
      // The message can hold a vendor reply, so the line holds the code only.
      writeLine(out, 'store', 'warn', 'The read of the secret store failed. Each old value stays in use.', { errorCode: code });
      throw toZelkovaError(error);
    }
    if (closed) return [];
    const changed: string[] = [];
    for (const row of rows) {
      const result = results.get(row.ref);
      if (result !== undefined && 'value' in result) {
        const digest = digestOf(result.value);
        if (values.get(row.name)?.digest !== digest) changed.push(row.name);
        values.set(row.name, { value: result.value, digest });
        lastReads.set(row.name, { at, code: null, reason: null });
      } else {
        lastReads.set(row.name, result === undefined ? { at, code: 'not_found', reason: null } : failureOf(result.error, at));
      }
    }
    return changed;
  };

  /**
   * Reads every reference of `secret_refs`. With `knownRevision`, the read keeps that
   * revision. Otherwise it asks the adapter for the revision first. A whole failure
   * clears the kept revision, so the next check reads again.
   */
  const readEvery = async (knownRevision?: string | null): Promise<string[]> => {
    if (adapter === undefined || closed) return [];
    let next: string | null;
    if (knownRevision !== undefined) {
      next = knownRevision;
    } else {
      try {
        next = await adapter.revision();
      } catch {
        next = null;
      }
    }
    const rows = await db.selectFrom('secret_refs').select(['name', 'ref']).execute();
    const names = new Set(rows.map((row) => row.name));
    for (const name of [...values.keys()]) if (!names.has(name)) values.delete(name);
    for (const name of [...lastReads.keys()]) if (!names.has(name)) lastReads.delete(name);
    let changed: string[];
    try {
      changed = await readRows(rows);
    } catch (error) {
      revision = null;
      throw error;
    }
    revision = next;
    return changed;
  };

  /**
   * Reads the reference of one name. A name with no row any more loses its value. With
   * `notified`, the read skips the row of a put of this instance, because that put reads it.
   */
  const readOne = async (name: string, notified = false): Promise<string[]> => {
    const row = await db
      .selectFrom('secret_refs')
      .select(['name', 'ref', 'updated_at'])
      .where('name', '=', name)
      .executeTakeFirst();
    if (row === undefined) {
      values.delete(name);
      lastReads.delete(name);
      return [];
    }
    const own = ownPuts.get(name);
    if (notified && own !== undefined && own.ref === row.ref && own.at === new Date(row.updated_at).getTime()) {
      ownPuts.delete(name);
      return [];
    }
    try {
      return await readRows([row]);
    } catch (error) {
      revision = null;
      throw error;
    }
  };

  /** Runs a read in the queue, gives its changed names to the listeners, and ignores a failure. */
  const background = (read: () => Promise<string[]>): Promise<void> =>
    serial(read).then(notify, () => {
      // `readRows` wrote the line, and `list` shows the code.
    });

  /** The check: only a new revision reads every reference again. */
  const check = async (): Promise<void> => {
    if (adapter === undefined || closed) return;
    await background(async () => {
      let next: string;
      try {
        next = await adapter.revision();
      } catch (error) {
        revision = null;
        writeLine(out, 'store', 'warn', 'The check of the secret store failed. The next check reads each secret.', {
          errorCode: toZelkovaError(error).code,
        });
        return [];
      }
      if (next === revision) return [];
      return readEvery(next);
    });
  };

  const scheduleCheck = (): void => {
    if (closed || adapter === undefined) return;
    timer = clock.setTimeout(() => {
      void check().finally(scheduleCheck);
    }, options.checkIntervalMs);
  };

  const requireLogger = (): AdminLogWriter => {
    const logger = options.logger();
    if (logger === null) {
      throw new ZelkovaError('internal', 'The secret store has no logger. Call attachLogger before put, delete or reload.');
    }
    return logger;
  };

  const requireAdapter = (): SecretStoreAdapter => {
    if (adapter === undefined) throw new ZelkovaError('internal', 'This store has no secret store adapter.');
    return adapter;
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
    async start() {
      if (adapter === undefined) return;
      await background(() => readEvery());
      scheduleCheck();
    },

    notified(payload) {
      if (payload.startsWith(RELOAD_PREFIX)) {
        if (payload.slice(RELOAD_PREFIX.length) === options.instanceId) return;
        void background(() => readEvery());
        return;
      }
      void background(() => readOne(payload, true));
    },

    readAll: () => background(() => readEvery()),

    close() {
      closed = true;
      timer?.cancel();
      timer = undefined;
    },

    async put(name, kind, source, actor) {
      checkNewName(name);
      if (!SECRET_KINDS.includes(kind)) {
        throw new ZelkovaError('invalid_input', `The secret kind "${String(kind)}" is not known.`, { kind });
      }
      const target = requireAdapter();
      const hasValue = typeof source === 'object' && source !== null && 'value' in source;
      const hasRef = typeof source === 'object' && source !== null && 'ref' in source;
      // The `database` store takes the value, and its reference is the name. Each other store takes only a reference.
      const database = isDatabaseSecretStore(target) ? target : null;
      let ref: string;
      let value: string | null = null;
      if (database !== null) {
        if (hasRef || !hasValue) {
          throw new ZelkovaError('invalid_input', 'The database secret store keeps the value. Send the value in "value", not a reference.', {
            field: 'ref',
          });
        }
        value = (source as { value: unknown }).value as string;
        if (typeof value !== 'string' || value === '') {
          throw new ZelkovaError('invalid_input', 'A secret value must be a string that is not empty.', { field: 'value' });
        }
        ref = name;
      } else {
        if (hasValue) {
          throw new ZelkovaError(
            'invalid_input',
            'Zelkova stores no secret value. Put the value in the secret store, and send its reference in "ref".',
            { field: 'value' },
          );
        }
        ref = hasRef ? ((source as { ref: unknown }).ref as string) : '';
        if (typeof ref !== 'string' || ref === '') {
          throw new ZelkovaError('invalid_input', 'A secret needs a reference in the secret store.');
        }
      }
      target.validate(ref);
      const logger = requireLogger();
      const now = clock.now();
      // The NOTIFY can reach the listener before the commit returns, so the mark comes first.
      ownPuts.set(name, { ref, at: now.getTime() });
      try {
        await db.transaction().execute(async (tx) => {
          if (database !== null && value !== null) await database.write(tx, { name, kind, value, at: now, actor });
          await tx
            .insertInto('secret_refs')
            .values({ name, kind, ref, updated_at: now, updated_by: actor })
            .onConflict((oc) => oc.column('name').doUpdateSet({ kind, ref, updated_at: now, updated_by: actor }))
            .execute();
          await sql`select pg_notify(${SECRETS_CHANNEL}, ${name})`.execute(tx);
          await logger.writeInTx(tx, adminEntry('secret.put', actor, { secret: name, secretKind: kind, ref }));
        });
      } catch (error) {
        ownPuts.delete(name);
        throw error;
      }
      // This instance reads the reference at once, and its listener skips this row. A failed read shows in `list`.
      await background(() => readOne(name));
    },

    async use(name) {
      checkName(name);
      const held = values.get(name);
      if (held !== undefined) return held.value;
      const row = await db.selectFrom('secret_refs').select('name').where('name', '=', name).executeTakeFirst();
      if (row === undefined) {
        throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`, { secret: name });
      }
      const last = lastReads.get(name);
      // A failure of the secret store never reaches a caller as 401 or 403. A reason such as `data_key_lost` replaces the code.
      const reason = last?.reason ?? last?.code ?? null;
      throw new ZelkovaError('source_unavailable', `The secret "${name}" has no value from the secret store.`, {
        secret: name,
        source: 'secret-store',
        ...(reason !== null ? { reason } : {}),
      });
    },

    async list(): Promise<SecretInfo[]> {
      const rows = await db
        .selectFrom('secret_refs')
        .select(['name', 'kind', 'ref', 'updated_at', 'updated_by'])
        .orderBy('name')
        .execute();
      return rows.map((row) => ({
        name: row.name,
        kind: row.kind,
        ref: row.ref,
        usedBy: referencesTo(row.name),
        updatedAt: new Date(row.updated_at).toISOString(),
        updatedBy: row.updated_by as AccountId,
        hasValue: values.has(row.name),
        lastRead: lastReads.get(row.name) ?? null,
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
        const deleted = await tx.deleteFrom('secret_refs').where('name', '=', name).returning(['kind', 'ref']).executeTakeFirst();
        if (deleted === undefined) {
          throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`, { secret: name });
        }
        // With each store: otherwise the upgrade hook of the next `zelkova migrate` adds the reference again.
        await tx.deleteFrom('secrets').where('name', '=', name).where('kind', '<>', 'internal').execute();
        await sql`select pg_notify(${SECRETS_CHANNEL}, ${name})`.execute(tx);
        await logger.writeInTx(tx, adminEntry('secret.delete', actor, { secret: name, secretKind: deleted.kind, ref: deleted.ref }));
      });
      values.delete(name);
      lastReads.delete(name);
    },

    async reload(actor) {
      requireAdapter();
      const logger = requireLogger();
      // A whole failure throws here. Then no NOTIFY goes out and no admin entry exists.
      const changed = await serial(() => readEvery());
      // The memory holds the new values now, so the listeners get the names also when the transaction fails.
      notify(changed);
      await db.transaction().execute(async (tx) => {
        await sql`select pg_notify(${SECRETS_CHANNEL}, ${RELOAD_PREFIX + options.instanceId})`.execute(tx);
        await logger.writeInTx(tx, adminEntry('secret.reload', actor, {}));
      });
      return changed;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The admin entry of a change to a secret. It holds the actor and the reference, never a value. */
function adminEntry(action: string, actor: AccountId, meta: Record<string, string>): Omit<LogEntry, 'id' | 'at'> {
  return { kind: 'admin', accountId: actor, outcome: 'ok', meta: { action, ...meta } };
}
