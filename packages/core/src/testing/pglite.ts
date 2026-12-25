import { PGlite } from '@electric-sql/pglite';
import { PostgresDialect } from 'kysely';
import type { PostgresPool, PostgresPoolClient } from 'kysely';

import type { StoreConnection } from '../store/index.js';

/**
 * A `StoreConnection` on an embedded PostgreSQL (PGlite) in the test process.
 *
 * PGlite has one session. A pool client here is a view of that session. One query
 * runs at a time, and a transaction holds the session from `begin` to `commit` or
 * `rollback`, so the queries of other clients wait for it.
 *
 * All clients share the session, so an advisory lock does not block a second client.
 *
 * `pg_try_advisory_lock` and its `pg_advisory_unlock` are the one exception. The
 * connection gives each pool client its own session for them, on all connections to
 * one PGlite. So a test can start two instances with one instance ID on one database.
 * A `migrate` call also waits for the lock `zelkova.migrate` of a different client.
 * The deadlock of #646 needs DBOS on a server, so `migrate-postgres.test.ts` shows it.
 * `endAdvisoryLockSession` ends such a session, as `pg_terminate_backend` does.
 */
export function pgliteConnection(db: PGlite): StoreConnection {
  const tryLocks = tryLocksOf(db);
  let queue: Promise<void> = Promise.resolve();
  let holder: object | null = null;

  /** Waits for the session. Returns the function that frees it. */
  const acquire = (): Promise<() => void> => {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = queue.then(() => release);
    queue = queue.then(() => next);
    return ready;
  };

  const run = async (text: string, parameters: readonly unknown[]) => {
    const result = parameters.length === 0 ? lastResult(await db.exec(text)) : await db.query(text, parameters as unknown[]);
    // `pg` returns bytea as a Buffer, and PGlite returns a Uint8Array.
    const rows = (result.rows as Record<string, unknown>[]).map((row) => {
      for (const key of Object.keys(row)) {
        const value = row[key];
        if (value instanceof Uint8Array && !Buffer.isBuffer(value)) row[key] = Buffer.from(value);
      }
      return row;
    });
    return { command: commandOf(text), rowCount: result.affectedRows ?? rows.length, rows };
  };

  const pool: PostgresPool = {
    options: {},
    async connect() {
      const owner = {};
      let releaseTx: (() => void) | null = null;
      const client = {
        release() {
          if (releaseTx !== null) {
            releaseTx();
            releaseTx = null;
            holder = null;
          }
        },
        async query(text: string, parameters: readonly unknown[]) {
          if (endedSessions.has(owner)) throw terminated();
          const tried = tryLock(tryLocks, owner, text, parameters);
          if (tried !== null) return tried;
          const command = commandOf(text);
          if (holder === owner) {
            const result = await run(text, parameters);
            if (command === 'COMMIT' || command === 'ROLLBACK') {
              holder = null;
              const free = releaseTx;
              releaseTx = null;
              free?.();
            }
            return result;
          }
          const free = await acquire();
          if (command === 'BEGIN') {
            holder = owner;
            releaseTx = free;
            try {
              return await run(text, parameters);
            } catch (error) {
              holder = null;
              releaseTx = null;
              free();
              throw error;
            }
          }
          try {
            return await run(text, parameters);
          } finally {
            free();
          }
        },
      };
      return client as unknown as PostgresPoolClient;
    },
    async end() {},
  };

  return {
    createDialect: () => new PostgresDialect({ pool }),
    async listen(channel, handlers) {
      const unsubscribe = await db.listen(channel, (payload) => handlers.onNotify(payload));
      return { close: () => unsubscribe() };
    },
  };
}

/** The holder of each key that `pg_try_advisory_lock` took, for each PGlite. */
const tryLocksByDatabase = new WeakMap<PGlite, Map<string, object>>();

function tryLocksOf(db: PGlite): Map<string, object> {
  let locks = tryLocksByDatabase.get(db);
  if (locks === undefined) {
    locks = new Map();
    tryLocksByDatabase.set(db, locks);
  }
  return locks;
}

/** The pool clients whose session `endAdvisoryLockSession` ended. */
const endedSessions = new WeakSet<object>();

/**
 * Ends the session of the pool client that holds the `pg_try_advisory_lock` key, as
 * `pg_terminate_backend` does. The session loses each of its locks, and each later
 * query of the client fails with the SQLSTATE `57P01`.
 * @returns `false` if no client holds the key.
 */
export function endAdvisoryLockSession(db: PGlite, key: string): boolean {
  const locks = tryLocksOf(db);
  const owner = locks.get(key);
  if (owner === undefined) return false;
  endedSessions.add(owner);
  for (const [held, holder] of [...locks]) if (holder === owner) locks.delete(held);
  return true;
}

function terminated(): Error {
  return Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
}

const TRY_LOCK = /^\s*select\s+pg_try_advisory_lock\(\$1::bigint\)(?:\s+as\s+(\w+))?\s*$/i;
const UNLOCK = /^\s*select\s+pg_advisory_unlock\(\$1::bigint\)(?:\s+as\s+(\w+))?\s*$/i;

/**
 * Runs `pg_try_advisory_lock` for the client `owner`, or its `pg_advisory_unlock`.
 * Returns `null` for each other query, and for an unlock of a key that no try took.
 */
function tryLock(locks: Map<string, object>, owner: object, text: string, parameters: readonly unknown[]) {
  const key = String(parameters[0]);
  const lock = TRY_LOCK.exec(text);
  if (lock !== null) {
    const holder = locks.get(key);
    if (holder === undefined) locks.set(key, owner);
    return answer(lock[1] ?? 'pg_try_advisory_lock', holder === undefined || holder === owner);
  }
  const unlock = UNLOCK.exec(text);
  if (unlock !== null && locks.has(key)) {
    const mine = locks.get(key) === owner;
    if (mine) locks.delete(key);
    return answer(unlock[1] ?? 'pg_advisory_unlock', mine);
  }
  return null;
}

function answer(column: string, value: boolean) {
  return { command: 'SELECT', rowCount: 1, rows: [{ [column]: value }] };
}

function commandOf(text: string): string {
  const word = /^\s*([a-z]+)/i.exec(text)?.[1]?.toUpperCase() ?? '';
  return word === 'START' ? 'BEGIN' : word;
}

function lastResult<T>(results: T[]): T {
  const last = results[results.length - 1];
  if (last === undefined) throw new Error('PGlite returned no result.');
  return last;
}

/** The data directory of an empty database, from the first `newPglite` of this process. */
let emptyDataDir: Promise<Blob> | undefined;

/**
 * A new, empty embedded PostgreSQL. `initdb` takes most of the start time. So only the
 * first call runs it, and each later call starts from a copy of that data directory.
 */
export async function newPglite(): Promise<PGlite> {
  if (emptyDataDir !== undefined) return PGlite.create({ loadDataDir: await emptyDataDir });
  const first = PGlite.create();
  emptyDataDir = first.then((pg) => pg.dumpDataDir('none'));
  try {
    await emptyDataDir;
  } catch (error) {
    // The next call tries again.
    emptyDataDir = undefined;
    throw error;
  }
  return first;
}
