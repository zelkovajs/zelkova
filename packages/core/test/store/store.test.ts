import { randomBytes } from 'node:crypto';

import { Kysely, PostgresDialect } from 'kysely';
import { describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';

import {
  advisoryLockKey,
  envMasterKeyProvider,
  isConnectionError,
  migrate,
  openSystemStore,
  checkStoreEnvironment,
  readStoreEnvironment,
  resolveStoreSettings,
  toStoreError,
  tryHoldAdvisoryLock,
} from '../../src/store/index.js';
import type { Database, StoreConnection } from '../../src/store/index.js';
import { newHarness, openMigrated } from './support/harness.js';
import { endAdvisoryLockSession, newPglite, pgliteConnection } from '../../src/testing/pglite.js';

/** A connection that records each use and reaches no database. */
function unreachableConnection(): { connection: StoreConnection; uses: string[] } {
  const uses: string[] = [];
  return {
    uses,
    connection: {
      createDialect() {
        uses.push('createDialect');
        return new PostgresDialect({
          pool: {
            options: {},
            connect: async () => {
              uses.push('connect');
              throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
            },
            end: async () => {},
          },
        });
      },
      async listen() {
        uses.push('listen');
        throw new Error('no database');
      },
    },
  };
}

const key = randomBytes(32).toString('base64');

describe('startup', () => {
  it('acceptance 13: the env provider with NODE_ENV=production exits before the store opens, and names the setting', async () => {
    const env = { ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY_PROVIDER: 'env', ZELKOVA_MASTER_KEY: key, NODE_ENV: 'production' };
    await expect(readStoreEnvironment(env)).rejects.toThrow(/ZELKOVA_MASTER_KEY_PROVIDER/);

    const { connection, uses } = unreachableConnection();
    const failure = await openSystemStore({
      connection,
      masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
      nodeEnv: 'production',
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ZelkovaError);
    expect((failure as ZelkovaError).message).toContain('ZELKOVA_MASTER_KEY_PROVIDER');
    expect((failure as ZelkovaError).details).toEqual({ setting: 'ZELKOVA_MASTER_KEY_PROVIDER' });
    expect(uses).toEqual([]);

    await expect(
      migrate({ connection, masterKeyProvider: envMasterKeyProvider(randomBytes(32)), nodeEnv: 'production' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(uses).toEqual([]);
  });

  it('exits with source_unavailable when PostgreSQL stays unreachable for the connect time', async () => {
    let now = 0;
    const clock = {
      now: () => new Date(now),
      setTimeout: () => ({ cancel() {} }),
      sleep: async (ms: number) => {
        now += ms;
      },
    };
    const { connection } = unreachableConnection();
    const failure = await openSystemStore({
      connection,
      masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
      nodeEnv: 'test',
      clock,
    }).catch((error: unknown) => error);
    expect((failure as ZelkovaError).code).toBe('source_unavailable');
    expect((failure as ZelkovaError).details).toMatchObject({ source: 'system-store' });
    expect(now).toBeGreaterThanOrEqual(29_000);
    expect(now).toBeLessThanOrEqual(30_000);
  });

  it('refuses a master key that does not unwrap the stored data keys', async () => {
    const harness = await newHarness();
    try {
      const store = await openMigrated(harness);
      await store.close();
      const failure = await openSystemStore({ ...harness.options, masterKeyProvider: envMasterKeyProvider(randomBytes(32)) }).catch(
        (error: unknown) => error,
      );
      expect((failure as ZelkovaError).code).toBe('internal');
      expect((failure as ZelkovaError).message).toContain('Use the same master key');
    } finally {
      await harness.pg.close();
    }
  });
});

describe('health and info', () => {
  it('reports the database, the master key and the last migration', async () => {
    const harness = await newHarness();
    try {
      const store = await openMigrated(harness);
      expect(await store.health()).toEqual({
        ok: true,
        checks: { database: 'ok', masterKey: 'ok', secretNotifications: 'ok', secretStore: 'ok' },
      });
      expect(await store.info()).toEqual({
        masterKeyProvider: 'env',
        secretStore: 'fake',
        lastMigration: { id: '202612110000_store_lost-data-keys', appliedAt: expect.any(String) },
      });
      await store.close();
    } finally {
      await harness.pg.close();
    }
  });
});

describe('configuration', () => {
  it('reads the bootstrap settings from the environment', async () => {
    const result = await readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY: key });
    expect(result.databaseUrl).toBe('postgres://zelkova@db/zelkova');
    expect(result.masterKeyProvider.id).toBe('env');
    expect(result.masterKeyProvider.keyRef).toMatch(/^sha256:[0-9a-f]{16}$/);
  });

  it('names each missing or invalid setting', async () => {
    await expect(readStoreEnvironment({ ZELKOVA_MASTER_KEY: key })).rejects.toThrow(/ZELKOVA_DATABASE_URL/);
    await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova' })).rejects.toThrow(/ZELKOVA_MASTER_KEY/);
    // The compose.yaml of a new project gives an empty ZELKOVA_MASTER_KEY when the operator sets no key.
    await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY: '' })).rejects.toThrow(
      'The environment variable ZELKOVA_MASTER_KEY is not set.',
    );
    await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY: 'c2hvcnQ=' })).rejects.toThrow(
      /32 bytes/,
    );
    await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY_PROVIDER: 'aws-kms' })).rejects.toThrow(
      'ZELKOVA_MASTER_KEY_PROVIDER "aws-kms" is not known. Use env or gcp-kms.',
    );
    await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY_PROVIDER: 'other' })).rejects.toThrow(
      /not known/,
    );
  });

  it('refuses a database URL that is not a PostgreSQL URL, and the message does not hold the value', async () => {
    for (const url of ['not a url', 'http://db/zelkova', 'host=db password=pw-in-dsn']) {
      await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: url, ZELKOVA_MASTER_KEY: key })).rejects.toThrow(/ZELKOVA_DATABASE_URL/);
    }
    await expect(readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'host=db password=pw-in-dsn', ZELKOVA_MASTER_KEY: key })).rejects.not.toThrow(
      /pw-in-dsn/,
    );
    expect((await readStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgresql://u:p@db:5432/z', ZELKOVA_MASTER_KEY: key })).databaseUrl).toBe(
      'postgresql://u:p@db:5432/z',
    );
  });

  it('checks no bootstrap variable if none is set', async () => {
    expect(await checkStoreEnvironment({})).toEqual([]);
    expect(await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: '', ZELKOVA_MASTER_KEY_PROVIDER: '' })).toEqual([]);
  });

  it('checks each bootstrap variable if one is set, as startup does, and gives each problem', async () => {
    expect(await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY: key })).toEqual([]);
    expect(await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova' })).toEqual([
      'The environment variable ZELKOVA_MASTER_KEY is not set.',
    ]);
    expect(await checkStoreEnvironment({ ZELKOVA_MASTER_KEY: key })).toEqual(['The environment variable ZELKOVA_DATABASE_URL is not set.']);
    const problems = await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: 'not a url', ZELKOVA_MASTER_KEY_PROVIDER: 'other' });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('ZELKOVA_DATABASE_URL');
    expect(problems[1]).toContain('not known');
    expect(await checkStoreEnvironment({ ZELKOVA_MASTER_KEY_PROVIDER: 'env' })).toEqual([
      'The environment variable ZELKOVA_DATABASE_URL is not set.',
      'The environment variable ZELKOVA_MASTER_KEY is not set.',
    ]);
    expect(await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY: 'c2hvcnQ=' })).toEqual([
      'ZELKOVA_MASTER_KEY must be 32 bytes in Base64.',
    ]);
    expect(await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY_REF: 'arn:aws:kms:key' })).toEqual([
      'The environment variable ZELKOVA_MASTER_KEY is not set.',
    ]);
  });

  it('accepts a Unix socket in the host parameter of a database URL with a user name and a host name', async () => {
    // A manual check on 2026-11-30 against PostgreSQL 16 on a socket only: pg and DBOS
    // both connected with this form. The host parameter replaces localhost.
    const url = 'postgresql://zelkova@localhost/db?host=/var/run/postgresql';
    const env = { ZELKOVA_DATABASE_URL: url, ZELKOVA_MASTER_KEY: key };
    expect(await checkStoreEnvironment(env)).toEqual([]);
    expect((await readStoreEnvironment(env)).databaseUrl).toBe(url);
  });

  it('refuses a database URL that DBOS refuses, and names the socket form that works', async () => {
    // pg connects with the first URL, but DBOS 5.7.0 refuses it when the executor starts:
    // "Invalid database URL: missing required field(s): username, hostname".
    const cases: [string, string][] = [
      ['postgresql:///db?host=/var/run/postgresql', 'has no user name and no host name.'],
      ['postgres://db/zelkova', 'has no user name.'],
      ['postgres://zelkova@db', 'has no database name.'],
      ['postgres://zelkova:pw-in-url@db/', 'has no database name.'],
    ];
    for (const [url, problem] of cases) {
      const env = { ZELKOVA_DATABASE_URL: url, ZELKOVA_MASTER_KEY: key };
      const problems = await checkStoreEnvironment(env);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`ZELKOVA_DATABASE_URL ${problem}`);
      expect(problems[0]).toContain('postgresql://<user>@localhost/<database>?host=/var/run/postgresql');
      expect(problems[0]).not.toContain('pw-in-url');
      await expect(readStoreEnvironment(env)).rejects.toThrow(expect.objectContaining({ code: 'invalid_input' }));
    }
    const long = { ZELKOVA_DATABASE_URL: `postgres://zelkova@db/${'d'.repeat(64)}`, ZELKOVA_MASTER_KEY: key };
    expect(await checkStoreEnvironment(long)).toEqual([
      'The database name in ZELKOVA_DATABASE_URL is longer than 63 characters. DBOS refuses a longer name.',
    ]);
    expect(await checkStoreEnvironment({ ...long, ZELKOVA_DATABASE_URL: `postgres://zelkova@db/${'d'.repeat(63)}` })).toEqual([]);
  });

  it('applies the defaults of the store settings', () => {
    const retentionDefaults = { retentionIntervalMs: 600_000, retentionBatchSize: 1000, retentionMaxRuntimeMs: 300_000 };
    const rotation = { dataKeyRotationMs: 30 * 86_400_000 };
    expect(resolveStoreSettings()).toEqual({
      poolMax: 20,
      statementTimeoutMs: 30_000,
      secretCheckIntervalMs: 900_000,
      ...rotation,
      ...retentionDefaults,
    });
    expect(resolveStoreSettings({ pool: { max: 5 }, statementTimeout: '5s', secretCheckInterval: '5m' })).toEqual({
      poolMax: 5,
      statementTimeoutMs: 5_000,
      secretCheckIntervalMs: 300_000,
      ...rotation,
      ...retentionDefaults,
    });
    expect(() => resolveStoreSettings({ secretCheckInterval: '4m' })).toThrow(/store.secretCheckInterval must be 5m or longer/);
    expect(resolveStoreSettings({ dataKeyRotation: '7d' })).toMatchObject({ dataKeyRotationMs: 7 * 86_400_000 });
    expect(() => resolveStoreSettings({ dataKeyRotation: '0s' })).toThrow(/store.dataKeyRotation/);
    expect(resolveStoreSettings({ retention: { interval: '1m', batchSize: 10, maxRuntime: '30s' } })).toMatchObject({
      retentionIntervalMs: 60_000,
      retentionBatchSize: 10,
      retentionMaxRuntimeMs: 30_000,
    });
    expect(() => resolveStoreSettings({ retention: { batchSize: 0 } })).toThrow(/store.retention.batchSize/);
    expect(() => resolveStoreSettings({ retention: { batchSize: 1.5 } })).toThrow(/store.retention.batchSize/);
    expect(() => resolveStoreSettings({ retention: { interval: '0s' } })).toThrow(/store.retention.interval/);
    expect(() => resolveStoreSettings({ retention: { maxRuntime: 'soon' as never } })).toThrow(/store.retention.maxRuntime/);
    expect(() => resolveStoreSettings({ pool: { max: 1 } })).toThrow(/store.pool.max/);
    expect(() => resolveStoreSettings({ statementTimeout: '5x' as never })).toThrow(/store.statementTimeout/);
  });
});

describe('advisory lock keys', () => {
  it('hashes a lock name to the same signed 64-bit key each time', () => {
    const k = advisoryLockKey('zelkova.migrate');
    expect(k).toBe(advisoryLockKey('zelkova.migrate'));
    expect(k).not.toBe(advisoryLockKey('zelkova.retention'));
    const n = BigInt(k);
    expect(n >= -(2n ** 63n) && n < 2n ** 63n).toBe(true);
  });
});

describe('a held advisory lock', () => {
  it('refuses a second session until the first releases the lock', async () => {
    const pg = await newPglite();
    // Two stores on one database, as two instances have.
    const first = new Kysely<Database>({ dialect: pgliteConnection(pg).createDialect() });
    const second = new Kysely<Database>({ dialect: pgliteConnection(pg).createDialect() });
    try {
      const held = await tryHoldAdvisoryLock(first, 'zelkova.instance.worker-1');
      expect(held).not.toBeNull();
      expect(await tryHoldAdvisoryLock(second, 'zelkova.instance.worker-1')).toBeNull();
      const other = await tryHoldAdvisoryLock(second, 'zelkova.instance.worker-2');
      expect(other).not.toBeNull();
      await held!.release();
      const next = await tryHoldAdvisoryLock(second, 'zelkova.instance.worker-1');
      expect(next).not.toBeNull();
      await next!.release();
      await other!.release();
    } finally {
      await first.destroy();
      await second.destroy();
      await pg.close();
    }
  });
});

describe('a lost advisory lock', () => {
  it('reports the loss after the server ends the session of the lock', async () => {
    const pg = await newPglite();
    const first = new Kysely<Database>({ dialect: pgliteConnection(pg).createDialect() });
    const second = new Kysely<Database>({ dialect: pgliteConnection(pg).createDialect() });
    try {
      const held = await tryHoldAdvisoryLock(first, 'zelkova.instance.worker-1');
      expect(await held!.check()).toBe(true);
      expect(endAdvisoryLockSession(pg, advisoryLockKey('zelkova.instance.worker-1'))).toBe(true);
      expect(await held!.check()).toBe(false);
      expect(await held!.check()).toBe(false);

      // PostgreSQL released the lock, so a different session can take it.
      const next = await tryHoldAdvisoryLock(second, 'zelkova.instance.worker-1');
      expect(next).not.toBeNull();
      // The release of the lost lock does not touch the lock of the other session.
      await held!.release();
      expect(await tryHoldAdvisoryLock(first, 'zelkova.instance.worker-1')).toBeNull();
      expect(await next!.check()).toBe(true);
      await next!.release();
    } finally {
      await first.destroy();
      await second.destroy();
      await pg.close();
    }
  });
});

describe('connection errors', () => {
  it('turns a connection error into source_unavailable and keeps a statement error', () => {
    const refused = toStoreError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    expect(refused).toMatchObject({ code: 'source_unavailable', details: { source: 'system-store' } });
    expect(isConnectionError(Object.assign(new Error('admin shutdown'), { code: '57P01' }))).toBe(true);

    const unique = Object.assign(new Error('duplicate key'), { code: '23505' });
    expect(toStoreError(unique)).toBe(unique);
  });
});
