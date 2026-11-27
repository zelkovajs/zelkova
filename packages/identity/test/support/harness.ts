import { randomBytes } from 'node:crypto';

import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';

import { systemClock } from '@zelkovajs/contracts';
import type { Clock } from '@zelkovajs/contracts';
import { createLogger, loggerContribution } from '@zelkovajs/logger';
import type { RunningLogger } from '@zelkovajs/logger';
import { envMasterKeyProvider, migrate, openSystemStore } from '@zelkovajs/store';
import type { Crypto, Database, OpenSystemStore, StoreOptions } from '@zelkovajs/store';

// The testing module (issue #23) will own the PGlite connection. Until then, the
// identity tests read it from the store tests.
import { newPglite, pgliteConnection } from '../../../store/test/support/pglite.js';
import { createIdentity, identityContribution } from '../../src/index.js';
import type { IdentityModule, IdentitySettingsInput } from '../../src/index.js';

export const PUBLIC_URL = 'https://zelkova.test';

const noCrypto: Crypto = {
  encrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
  decrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
};

export interface IdentityHarness {
  pg: PGlite;
  store: OpenSystemStore;
  logger: RunningLogger;
  identity: IdentityModule;
  /** Each standard output line of the logger. */
  lines: string[];
  storeOptions: StoreOptions;
  close(): Promise<void>;
}

/**
 * A migrated embedded database, the store, the logger and identity. The `clock`
 * goes to identity only. The store and the logger use the system clock, because
 * the background loop of the logger needs real timers.
 */
export async function newIdentityHarness(
  options: { settings?: Partial<IdentitySettingsInput>; clock?: Clock } = {},
): Promise<IdentityHarness> {
  const pg = await newPglite();
  const lines: string[] = [];
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    contributions: [loggerContribution, identityContribution],
    nodeEnv: 'test',
    out: () => {},
  };
  // `zelkova migrate` runs before the store opens. The admin entries of the upgrade
  // hooks have no `data`, so the logger of the migrate needs no encryption.
  const migrateDb = new Kysely<Database>({ dialect: storeOptions.connection.createDialect() });
  const migrateLogger = createLogger({ store: { db: migrateDb, crypto: noCrypto }, out: (line) => lines.push(line) });
  await migrate({ ...storeOptions, logger: migrateLogger });
  await migrateLogger.close();
  await migrateDb.destroy();

  const store = await openSystemStore(storeOptions);
  const logger = createLogger({ store, out: (line) => lines.push(line) });
  store.attachLogger(logger);
  const identity = await createIdentity({
    store,
    logger,
    settings: { publicUrl: PUBLIC_URL, ...options.settings },
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  return {
    pg,
    store,
    logger,
    identity,
    lines,
    storeOptions,
    async close() {
      await logger.close();
      await store.close();
      await pg.close();
    },
  };
}

/** Sends a request to the HTTP handler of identity, as a browser on the console sends it. */
export async function send(
  identity: IdentityModule,
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; cookie?: string } = {},
): Promise<Response> {
  const headers = new Headers({ origin: PUBLIC_URL });
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  if (options.cookie !== undefined) headers.set('cookie', options.cookie);
  return identity.httpHandler(
    new Request(`${PUBLIC_URL}${path}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
  );
}

/** The `name=value` pairs of the Set-Cookie headers, for the Cookie header of the next request. */
export function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

/** The token at the end of an invitation URL. */
export function tokenOf(inviteUrl: string): string {
  return inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
}

/** A clock for identity that moves only when a test calls `advance`. Its timers are real. */
export interface StepClock extends Clock {
  advance(ms: number): void;
}

export function stepClock(start = new Date()): StepClock {
  let now = start.getTime();
  return {
    now: () => new Date(now),
    setTimeout: (callback, ms) => systemClock.setTimeout(callback, ms),
    sleep: (ms, signal) => systemClock.sleep(ms, signal),
    advance(ms) {
      now += ms;
    },
  };
}
