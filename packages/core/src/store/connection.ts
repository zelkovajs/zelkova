import { PostgresDialect } from 'kysely';
import type { Dialect, PostgresPool, PostgresPoolClient } from 'kysely';
import pg from 'pg';

import { ZelkovaError } from '../contracts/index.js';

/** A channel subscription on a connection outside the pool. */
export interface Listener {
  close(): Promise<void>;
}

export interface ListenHandlers {
  onNotify(payload: string): void;
  /** The connection of the listener closed or failed. The listener sends no more notifications. */
  onLost(error: unknown): void;
}

/**
 * How the store reaches PostgreSQL. `pgConnection` reaches a PostgreSQL server.
 * Tests give an embedded PostgreSQL (PGlite) through the same interface.
 */
export interface StoreConnection {
  /** Makes a dialect with a new pool. Kysely ends that pool when the store closes. */
  createDialect(): Dialect;
  /** Listens on a channel on a connection outside the pool. */
  listen(channel: string, handlers: ListenHandlers): Promise<Listener>;
}

export interface PgConnectionOptions {
  /** `ZELKOVA_DATABASE_URL`. It must be a direct connection, not a transaction-mode pooler. */
  url: string;
  /** `store.pool.max`. */
  poolMax: number;
  /** `store.statementTimeout`, in milliseconds. */
  statementTimeoutMs: number;
}

/** A connection to a PostgreSQL server through the `pg` driver. */
export function pgConnection(options: PgConnectionOptions): StoreConnection {
  return {
    createDialect() {
      const pool = new pg.Pool({
        connectionString: options.url,
        max: options.poolMax,
        statement_timeout: options.statementTimeoutMs,
      });
      // An idle client can fail when the server closes. `pg` then emits `error` on the
      // pool, and Node.js stops the process if nothing handles the event. The pool
      // drops that client, and the next query reports the problem.
      pool.on('error', () => {});
      return new PostgresDialect({ pool: unavailableOnConnectionError(pool) });
    },
    async listen(channel, handlers) {
      const client = new pg.Client({ connectionString: options.url });
      let open = true;
      const lost = (error: unknown): void => {
        if (!open) return;
        open = false;
        handlers.onLost(error);
      };
      client.on('error', lost);
      client.on('end', () => lost(new Error('The listener connection closed.')));
      client.on('notification', (message) => {
        if (message.channel === channel) handlers.onNotify(message.payload ?? '');
      });
      try {
        await client.connect();
        await client.query(`LISTEN ${client.escapeIdentifier(channel)}`);
      } catch (error) {
        open = false;
        await client.end().catch(() => {});
        throw toStoreError(error);
      }
      return {
        async close() {
          open = false;
          await client.end();
        },
      };
    },
  };
}

/** SQLSTATE classes that mean the connection, not the statement, failed. */
const CONNECTION_SQLSTATE = /^(08|57P0[1-3])/;

/**
 * Returns true if the error means that PostgreSQL is not reachable. A statement
 * error, such as a unique violation, has a five-character SQLSTATE and returns false.
 */
export function isConnectionError(error: unknown): boolean {
  if (error instanceof ZelkovaError) return error.code === 'source_unavailable';
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    return CONNECTION_SQLSTATE.test(code);
  }
  return true;
}

/**
 * Turns a connection error into `source_unavailable` with `details.source = 'system-store'`,
 * so a step retries it. Returns each other error as it is.
 */
export function toStoreError(error: unknown): unknown {
  if (!isConnectionError(error) || error instanceof ZelkovaError) return error;
  return new ZelkovaError('source_unavailable', 'The system store is not reachable.', { source: 'system-store' }, {
    cause: error,
  });
}

/** Wraps a `pg` pool so that a connection error becomes `source_unavailable`. */
function unavailableOnConnectionError(pool: pg.Pool): PostgresPool {
  // Kysely keeps one connection object for each client object, so each client keeps one wrapper.
  const wrappers = new WeakMap<pg.PoolClient, PostgresPoolClient>();
  return {
    options: pool.options,
    async connect() {
      let client: pg.PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        throw toStoreError(error);
      }
      let wrapper = wrappers.get(client);
      if (wrapper === undefined) {
        const inner = client;
        // The pool removes its own `error` handler while a client is out of the pool.
        // The client of a held advisory lock stays out while the instance runs. If the
        // server ends that connection, Node.js stops the process unless a handler exists.
        // The next query of the client then reports the problem.
        inner.on('error', () => {});
        wrapper = {
          processID: (inner as unknown as { processID?: number }).processID,
          release: (destroy?: boolean) => inner.release(destroy),
          query: (async (sql: string, parameters: readonly unknown[]) => {
            try {
              return await inner.query(sql, parameters as unknown[]);
            } catch (error) {
              throw toStoreError(error);
            }
          }) as unknown as PostgresPoolClient['query'], // The store sets no cursor, so Kysely calls only this form.
        };
        wrappers.set(client, wrapper);
      }
      return wrapper;
    },
    end: () => pool.end(),
  };
}
