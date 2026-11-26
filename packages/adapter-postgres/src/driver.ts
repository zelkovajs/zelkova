import type { ConnectionOptions } from 'node:tls';

import pg from 'pg';

/** The connection settings of one adapter instance. */
export interface PostgresSettings {
  host: string;
  port: number;
  database: string;
  user: string;
  /** The credential that access management gave to `open`. `null` if the config has no `credentials`. */
  password: string | null;
  ssl: boolean | ConnectionOptions | undefined;
  poolMax: number;
  statementTimeoutMs: number;
}

export interface PostgresQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

/** One connection that the adapter holds for one transaction. */
export interface PostgresClient {
  query(text: string, values: readonly unknown[]): Promise<PostgresQueryResult>;
  /** Asks the server to stop the statement that runs now on this connection. It never throws. */
  cancel(): Promise<void>;
  /** Gives the connection back to the pool. With `destroy`, the pool closes it instead. */
  release(destroy: boolean): void;
}

export interface PostgresPool {
  connect(): Promise<PostgresClient>;
  end(): Promise<void>;
}

/**
 * Makes the pool of one adapter instance. `pgDriver` reaches a PostgreSQL server.
 * Tests give an embedded PostgreSQL (PGlite) through the same interface.
 */
export type PostgresDriver = (settings: PostgresSettings) => PostgresPool;

/** The driver on the `pg` package. */
export const pgDriver: PostgresDriver = (settings) => {
  const config: pg.ClientConfig = {
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    ...(settings.password === null ? {} : { password: settings.password }),
    ...(settings.ssl === undefined ? {} : { ssl: settings.ssl }),
    connectionTimeoutMillis: settings.statementTimeoutMs,
  };
  const pool = new pg.Pool({ ...config, max: settings.poolMax, statement_timeout: settings.statementTimeoutMs });
  // An idle client can fail when the server closes. `pg` then emits `error` on the pool,
  // and Node.js stops the process if nothing handles the event. The pool drops that
  // client, and the next query reports the problem.
  pool.on('error', () => {});

  return {
    async connect() {
      const client = await pool.connect();
      return {
        query: async (text, values) => {
          const result = await client.query(text, values as unknown[]);
          return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
        },
        async cancel() {
          // A cancel needs a second connection. It does not use the pool, because each
          // connection of a full pool can wait for the statement that it must stop.
          const pid = (client as unknown as { processID?: unknown }).processID;
          if (typeof pid !== 'number') return;
          const canceller = new pg.Client(config);
          canceller.on('error', () => {});
          try {
            await canceller.connect();
            await canceller.query('select pg_cancel_backend($1)', [pid]);
          } catch {
            // The adapter destroys the connection after a cancel, so a failed cancel loses nothing more.
          } finally {
            await canceller.end().catch(() => {});
          }
        },
        release: (destroy) => client.release(destroy),
      };
    },
    end: () => pool.end(),
  };
};
