import type { PGlite } from '@electric-sql/pglite';

import type { PostgresDriver } from '@zelkovajs/adapter-postgres';

/**
 * A `PostgresDriver` on an embedded PostgreSQL (PGlite) in the test process, so the
 * real PostgreSQL adapter runs its SQL without a database server.
 *
 * PGlite has one session. A client holds that session from `connect` to `release`,
 * so the clients of the pool take turns. PGlite checks no password.
 */
export function pgliteDriver(db: PGlite): PostgresDriver {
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

  return () => ({
    async connect() {
      const free = await acquire();
      let released = false;
      return {
        async query(text, values) {
          const result = await db.query(text, values as unknown[]);
          const rows = result.rows as Record<string, unknown>[];
          return { rows, rowCount: result.affectedRows ?? rows.length };
        },
        async cancel() {},
        release() {
          if (released) return;
          released = true;
          free();
        },
      };
    },
    async end() {},
  });
}
