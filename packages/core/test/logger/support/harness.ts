import { randomBytes } from 'node:crypto';

import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import type { Dialect, Driver } from 'kysely';

import { systemClock } from '../../../src/contracts/index.js';
import type { Clock } from '../../../src/contracts/index.js';
import { envMasterKeyProvider, migrate, openSystemStore } from '../../../src/store/index.js';
import type { Database, OpenSystemStore, StoreOptions } from '../../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
import { newPglite, pgliteConnection } from '../../../src/testing/pglite.js';
import { createLogger, loggerContribution } from '../../../src/logger/index.js';
import type { LogSettingsInput, LoggerOptions, RunningLogger } from '../../../src/logger/index.js';

export interface LoggerHarness {
  /** The secret store of the store. A test puts each value in it. */
  secretStore: FakeSecretStore;
  pg: PGlite;
  store: OpenSystemStore;
  logger: RunningLogger;
  /** Each standard output line of the logger. */
  lines: string[];
  /** Makes the database of the logger unreachable, or reachable again. */
  setDown(down: boolean): void;
  close(): Promise<void>;
}

/**
 * Wraps a dialect. While `isDown` returns true, each new connection fails as a
 * connection to a stopped PostgreSQL server fails.
 */
function flakyDialect(inner: Dialect, isDown: () => boolean): Dialect {
  return {
    createAdapter: () => inner.createAdapter(),
    createIntrospector: (db) => inner.createIntrospector(db),
    createQueryCompiler: () => inner.createQueryCompiler(),
    createDriver(): Driver {
      const driver = inner.createDriver();
      return new Proxy(driver, {
        get(target, property, receiver) {
          if (property === 'acquireConnection') {
            return async () => {
              if (isDown()) throw Object.assign(new Error('connection refused'), { code: '08006' });
              return target.acquireConnection();
            };
          }
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}

/** A migrated embedded database, the store, and a logger that the store uses for its admin entries. */
export async function newLoggerHarness(
  options: { settings?: LogSettingsInput; clock?: Clock; metrics?: LoggerOptions['metrics'] } = {},
): Promise<LoggerHarness> {
  const pg = await newPglite();
  const lines: string[] = [];
  const connection = pgliteConnection(pg);
  const secretStore = fakeSecretStore();
  const storeOptions: StoreOptions = {
    connection,
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    secretStore,
    contributions: [loggerContribution],
    nodeEnv: 'test',
    out: () => {},
  };
  await migrate(storeOptions);
  const store = await openSystemStore(storeOptions);
  let down = false;
  const db = new Kysely<Database>({ dialect: flakyDialect(connection.createDialect(), () => down) });
  const logger = createLogger({
    store: { db, crypto: store.crypto },
    settings: options.settings,
    clock: options.clock ?? systemClock,
    out: (line) => lines.push(line),
    ...(options.metrics !== undefined ? { metrics: options.metrics } : {}),
  });
  store.attachLogger(logger);
  return {
    pg,
    store,
    secretStore,
    logger,
    lines,
    setDown(next) {
      down = next;
    },
    async close() {
      down = false;
      await logger.close();
      await db.destroy();
      await store.close();
      await pg.close();
    },
  };
}

/** Lets the pending promises and the embedded database work for a moment of real time. */
export function settle(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
