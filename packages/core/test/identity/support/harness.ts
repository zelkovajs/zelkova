import { randomBytes } from 'node:crypto';

import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';

import { systemClock } from '../../../src/contracts/index.js';
import type { Clock } from '../../../src/contracts/index.js';
import { createLogger, loggerContribution } from '../../../src/logger/index.js';
import type { RunningLogger } from '../../../src/logger/index.js';
import { envMasterKeyProvider, migrate, openSystemStore } from '../../../src/store/index.js';
import type { Database, OpenSystemStore, StoreOptions } from '../../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
import { newPglite, pgliteConnection } from '../../../src/testing/pglite.js';
import { noCrypto } from '../../store/support/harness.js';
import { createIdentity, identityContribution } from '../../../src/identity/index.js';
import type { ConsentGrants } from '../../../src/identity/grants.js';
import type { ClientMetadataFetch, IdentityModule, IdentitySettingsInput } from '../../../src/identity/index.js';

export const PUBLIC_URL = 'https://zelkova.test';

export interface IdentityHarness {
  /** The secret store of the store. A test puts each value in it. */
  secretStore: FakeSecretStore;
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
 *
 * `identity.requireMfaForAdmins` is off unless the test turns it on. Most tests sign an
 * owner in with a password. The tests of the factor rule turn the setting on.
 */
export async function newIdentityHarness(
  options: { settings?: Partial<IdentitySettingsInput>; clock?: Clock; clientMetadataFetch?: ClientMetadataFetch } = {},
): Promise<IdentityHarness> {
  const pg = await newPglite();
  const lines: string[] = [];
  const secretStore = fakeSecretStore();
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    secretStore,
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
    settings: { publicUrl: PUBLIC_URL, requireMfaForAdmins: false, ...options.settings },
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.clientMetadataFetch !== undefined ? { clientMetadataFetch: options.clientMetadataFetch } : {}),
  });
  return {
    pg,
    store,
    secretStore,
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

/** A consent decision for a raw Better Auth in a test that never consents. */
export const noConsent: ConsentGrants = {
  check: () => Promise.reject(new Error('This test does not consent.')),
  record: () => Promise.reject(new Error('This test does not consent.')),
};
