import type { PGlite } from '@electric-sql/pglite';

import type { PostgresClient, PostgresDriver, PostgresQueryResult, PostgresSettings } from '../../src/index.js';

export interface PgliteDriverOptions {
  /** The password that the fake server accepts. Without it, the fake server accepts each password. */
  password?: string;
  /** If true, each connection fails as if the server is not reachable. */
  unreachable?: boolean;
}

/** What the fake server saw. */
export interface PgliteDriverLog {
  connects: number;
  queries: string[];
  cancels: number;
  destroyed: number;
  settings: PostgresSettings[];
}

/**
 * A `PostgresDriver` on an embedded PostgreSQL (PGlite) in the test process.
 *
 * PGlite has one session. A client here holds that session from `connect` to `release`,
 * so the clients of the pool take turns.
 *
 * The driver fakes three things at the `pg` client boundary, because PGlite cannot show them:
 * - a rejected password (PGlite checks no password), with SQLSTATE 28P01;
 * - a server that is not reachable, with the Node.js code ECONNREFUSED;
 * - `pg_sleep($1)`. PGlite runs a statement in the thread of the test, so a real sleep
 *   stops all timers. The fake sleep waits without PGlite, and `cancel` or the
 *   `statement_timeout` of the transaction stops it with SQLSTATE 57014, as a server does.
 */
export function pgliteDriver(db: PGlite, options: PgliteDriverOptions = {}): { driver: PostgresDriver; log: PgliteDriverLog } {
  const log: PgliteDriverLog = { connects: 0, queries: [], cancels: 0, destroyed: 0, settings: [] };
  let queue: Promise<void> = Promise.resolve();

  const acquire = (): Promise<() => void> => {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = queue.then(() => release);
    queue = queue.then(() => next);
    return ready;
  };

  const driver: PostgresDriver = (settings) => {
    log.settings.push(settings);
    return {
      async connect(): Promise<PostgresClient> {
        if (options.unreachable === true) {
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
        }
        if (options.password !== undefined && settings.password !== options.password) {
          throw Object.assign(new Error(`password authentication failed for user "${settings.user}"`), { code: '28P01' });
        }
        const free = await acquire();
        log.connects += 1;
        let inTransaction = false;
        let timeoutMs: number | null = null;
        let stopSleep: ((error: Error) => void) | null = null;
        let released = false;

        const sleep = (seconds: number): Promise<PostgresQueryResult> =>
          new Promise((resolve, reject) => {
            const limit = timeoutMs;
            const wait = seconds * 1000;
            const end = (error: Error | null) => {
              clearTimeout(timer);
              stopSleep = null;
              if (error === null) resolve({ rows: [{ pg_sleep: '' }], rowCount: 1 });
              else reject(error);
            };
            const timer =
              limit !== null && limit < wait
                ? setTimeout(() => end(statementError('canceling statement due to statement timeout')), limit)
                : setTimeout(() => end(null), wait);
            stopSleep = end;
          });

        return {
          async query(text, values) {
            if (released) throw new Error('The client was released.');
            log.queries.push(text);
            const setTimeoutMatch = /^SET LOCAL statement_timeout = (\d+)$/.exec(text);
            if (setTimeoutMatch !== null) timeoutMs = Number(setTimeoutMatch[1]);
            if (/^BEGIN/.test(text)) inTransaction = true;
            if (text === 'COMMIT' || text === 'ROLLBACK') {
              inTransaction = false;
              timeoutMs = null;
            }
            if (/pg_sleep\(\$1\)/.test(text)) return sleep(Number(values[0]));
            const result = await db.query(text, values as unknown[]);
            const rows = result.rows as Record<string, unknown>[];
            return { rows, rowCount: result.affectedRows ?? rows.length };
          },
          async cancel() {
            log.cancels += 1;
            stopSleep?.(statementError('canceling statement due to user request'));
          },
          release(destroy) {
            if (released) return;
            released = true;
            if (destroy) log.destroyed += 1;
            // A server rolls back the open transaction of a closed connection.
            const cleanup = destroy && inTransaction ? db.query('ROLLBACK').then(() => undefined) : Promise.resolve();
            void cleanup.finally(free);
          },
        };
      },
      async end() {},
    };
  };

  return { driver, log };
}

function statementError(message: string): Error {
  return Object.assign(new Error(message), { code: '57014' });
}
