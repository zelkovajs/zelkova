import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MIGRATE_ACTOR } from '../../src/contracts/index.js';
import type { AccountId } from '../../src/contracts/index.js';

import { envMasterKeyProvider, openSystemStore, readNewMasterKeyProvider, rewrapMasterKey } from '../../src/store/index.js';
import type { MasterKeyProvider, OpenSystemStore } from '../../src/store/index.js';
import { fakeLogger, fakeLoggerContribution, newHarness, openMigrated, readFakeLogs } from './support/harness.js';
import type { Harness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;

/** The admin entries of the rewrap. The secret store writes entries of its own. */
async function rewrapEntries(store: OpenSystemStore): Promise<Awaited<ReturnType<typeof readFakeLogs>>> {
  return (await readFakeLogs(store)).filter((entry) => entry.meta?.['action'] === 'keys.rewrap');
}

/** Reads each `_enc` column of each table, so that a test can compare the bytes. */
async function everyEncValue(store: OpenSystemStore): Promise<Record<string, string[]>> {
  const { rows: columns } = await sql<{ table_name: string; column_name: string }>`
    select table_name, column_name from information_schema.columns
    where table_schema = 'public' and column_name like '%\\_enc' order by table_name, column_name`.execute(store.db);
  const values: Record<string, string[]> = {};
  for (const column of columns) {
    const { rows } = await sql<{ v: Buffer | null }>`
      select ${sql.ref(column.column_name)} as v from ${sql.table(column.table_name)} order by 1`.execute(store.db);
    values[`${column.table_name}.${column.column_name}`] = rows.map((row) => (row.v === null ? 'null' : row.v.toString('hex')));
  }
  return values;
}

async function readDataKeys(store: OpenSystemStore): Promise<{ id: string; wrapped_key: Buffer; master_key_ref: string }[]> {
  const { rows } = await sql<{ id: string; wrapped_key: Buffer; master_key_ref: string }>`
    select id, wrapped_key, master_key_ref from data_keys order by id`.execute(store.db);
  return rows;
}

/** Adds a second data key, wrapped by `provider`, and retires the first one. */
async function addSecondDataKey(store: OpenSystemStore, provider: MasterKeyProvider): Promise<void> {
  await sql`update data_keys set retired_at = now()`.execute(store.db);
  await sql`insert into data_keys (id, wrapped_key, master_key_provider, master_key_ref)
    values ('dk_zzsecond', ${await provider.wrap(randomBytes(32))}, ${provider.id}, ${provider.keyRef})`.execute(store.db);
}

describe('zelkova keys rewrap (store)', () => {
  let harness: Harness;
  let store: OpenSystemStore;
  let oldKey: MasterKeyProvider;

  beforeEach(async () => {
    harness = await newHarness();
    oldKey = harness.options.masterKeyProvider;
    store = await openMigrated(harness);
  });

  afterEach(async () => {
    await store.close();
    await harness.pg.close();
  });

  it('acceptance 7: after a master key change, all old rows still decrypt, and no _enc column changed', async () => {
    // The first data key encrypts one row. The second data key encrypts the other rows.
    await store.secrets.put('model.openai', 'model', 'sk-old-row', admin);
    await addSecondDataKey(store, oldKey);
    await store.close();
    store = await openMigrated(harness);
    await store.secrets.put('connection.crm-db', 'connection', 'postgres://crm:pw@db/crm', admin);
    const ctx = { table: 't', column: 'c_enc', rowId: 'r1' };
    const blob = await store.crypto.encrypt('kept', ctx);
    const encBefore = await everyEncValue(store);
    expect(encBefore['secrets.value_enc']).toHaveLength(2);
    const keysBefore = await readDataKeys(store);
    await store.close();

    const newKey = envMasterKeyProvider(randomBytes(32));
    const result = await rewrapMasterKey({
      connection: harness.options.connection,
      oldMasterKeyProvider: oldKey,
      newMasterKeyProvider: newKey,
      logger: fakeLogger,
      contributions: [fakeLoggerContribution],
      nodeEnv: 'test',
    });
    expect(result.rewrapped).toEqual(keysBefore.map((row) => row.id));
    expect(result.alreadyRewrapped).toEqual([]);

    store = await openSystemStore({ ...harness.options, masterKeyProvider: newKey });
    store.attachLogger(fakeLogger);
    expect(await everyEncValue(store)).toEqual(encBefore);
    expect(await store.secrets.use('model.openai')).toBe('sk-old-row');
    expect(await store.secrets.use('connection.crm-db')).toBe('postgres://crm:pw@db/crm');
    expect(await store.crypto.decrypt(blob, ctx)).toBe('kept');
    expect(await rewrapEntries(store)).toMatchObject([{ kind: 'admin', meta: { action: 'keys.rewrap', dataKeys: 2 } }]);

    const keysAfter = await readDataKeys(store);
    expect(keysAfter.map((row) => row.master_key_ref)).toEqual([newKey.keyRef, newKey.keyRef]);
    for (const [i, row] of keysAfter.entries()) expect(row.wrapped_key.equals(keysBefore[i]!.wrapped_key)).toBe(false);

    // The old master key no longer opens the store.
    await expect(openSystemStore(harness.options)).rejects.toThrow(/Use the same master key/);

    // A second run changes nothing.
    const again = await rewrapMasterKey({
      connection: harness.options.connection,
      oldMasterKeyProvider: oldKey,
      newMasterKeyProvider: newKey,
      logger: fakeLogger,
      contributions: [fakeLoggerContribution],
      nodeEnv: 'test',
    });
    expect(again).toEqual({ rewrapped: [], alreadyRewrapped: keysAfter.map((row) => row.id) });
    // The second run changes no data key, so it writes no second entry.
    expect(await rewrapEntries(store)).toHaveLength(1);
  });

  it('writes one admin entry with the count and the two master keys, and no key material', async () => {
    await addSecondDataKey(store, oldKey);
    const keysBefore = await readDataKeys(store);
    const dataKeys = await Promise.all(keysBefore.map((row) => oldKey.unwrap(row.wrapped_key)));
    const oldSecret = randomBytes(32);
    const newSecret = randomBytes(32);
    const oldProvider = envMasterKeyProvider(oldSecret);
    await store.close();
    // The test needs the bytes of the old master key, so it rewraps to a known key first.
    await rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: oldProvider, logger: fakeLogger, nodeEnv: 'test' });
    const newProvider = envMasterKeyProvider(newSecret);
    await rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldProvider, newMasterKeyProvider: newProvider, logger: fakeLogger, nodeEnv: 'test' });
    store = await openSystemStore({ ...harness.options, masterKeyProvider: newProvider });
    store.attachLogger(fakeLogger);

    const entries = await rewrapEntries(store);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toEqual({
      kind: 'admin',
      accountId: MIGRATE_ACTOR,
      outcome: 'ok',
      meta: {
        action: 'keys.rewrap',
        dataKeys: 2,
        alreadyRewrapped: 0,
        oldMasterKeyProvider: 'env',
        oldMasterKeyRef: oldProvider.keyRef,
        newMasterKeyProvider: 'env',
        newMasterKeyRef: newProvider.keyRef,
      },
    });

    const keysAfter = await readDataKeys(store);
    const text = JSON.stringify(entries);
    const material = [oldSecret, newSecret, ...dataKeys, ...keysBefore.map((row) => row.wrapped_key), ...keysAfter.map((row) => row.wrapped_key)];
    for (const bytes of material) {
      for (const encoding of ['base64', 'base64url', 'hex'] as const) expect(text).not.toContain(bytes.toString(encoding));
    }
  });

  it('writes no admin entry when the transaction rolls back', async () => {
    const real = envMasterKeyProvider(randomBytes(32));
    const failing: MasterKeyProvider = { ...real, wrap: () => Promise.reject(new Error('The key service is not reachable.')) };
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: failing, logger: fakeLogger, nodeEnv: 'test' }),
    ).rejects.toThrow('The key service is not reachable.');

    // A logger that fails rolls back the new wraps too.
    const before = await readDataKeys(store);
    const broken = { writeInTx: () => Promise.reject(new Error('The log table is not reachable.')) };
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: real, logger: broken, nodeEnv: 'test' }),
    ).rejects.toThrow('The log table is not reachable.');
    expect(await readDataKeys(store)).toEqual(before);
    expect(await rewrapEntries(store)).toEqual([]);
  });

  it('refuses to run while the migration of the logger table is pending', async () => {
    const pendingLog = { module: 'laterlog', migrations: [{ id: '209901010000_laterlog_init', sql: ['select 1'] }] };
    await expect(
      rewrapMasterKey({
        connection: harness.options.connection,
        oldMasterKeyProvider: oldKey,
        newMasterKeyProvider: envMasterKeyProvider(randomBytes(32)),
        logger: fakeLogger,
        contributions: [pendingLog],
        nodeEnv: 'test',
      }),
    ).rejects.toThrow(/lacks 1 migration\(s\): 209901010000_laterlog_init/);
  });

  it('leaves each data key as it was when the new provider fails at the second key', async () => {
    await addSecondDataKey(store, oldKey);
    const before = await readDataKeys(store);
    const real = envMasterKeyProvider(randomBytes(32));
    let calls = 0;
    const failing: MasterKeyProvider = {
      ...real,
      async wrap(dataKey) {
        calls += 1;
        if (calls === 2) throw new Error('The key service is not reachable.');
        return real.wrap(dataKey);
      },
    };
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: failing, logger: fakeLogger, nodeEnv: 'test' }),
    ).rejects.toThrow('The key service is not reachable.');
    expect(calls).toBe(2);
    expect(await readDataKeys(store)).toEqual(before);
    expect(await rewrapEntries(store)).toEqual([]);
  });

  it('refuses a new provider that cannot unwrap its own output, and changes nothing', async () => {
    const before = await readDataKeys(store);
    const real = envMasterKeyProvider(randomBytes(32));
    const broken: MasterKeyProvider = { ...real, unwrap: async () => randomBytes(32) };
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: broken, logger: fakeLogger, nodeEnv: 'test' }),
    ).rejects.toThrow(/gave a different data key back/);
    expect(await readDataKeys(store)).toEqual(before);
    expect(await rewrapEntries(store)).toEqual([]);
  });

  it('refuses a wrong old master key, and the same key as old and new', async () => {
    const before = await readDataKeys(store);
    const other = envMasterKeyProvider(randomBytes(32));
    const third = envMasterKeyProvider(randomBytes(32));
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: other, newMasterKeyProvider: third, logger: fakeLogger, nodeEnv: 'test' }),
    ).rejects.toThrow(/Give the master key that wrapped it/);
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: oldKey, logger: fakeLogger, nodeEnv: 'test' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      rewrapMasterKey({ connection: harness.options.connection, oldMasterKeyProvider: oldKey, newMasterKeyProvider: other, logger: fakeLogger, nodeEnv: 'production' }),
    ).rejects.toThrow(/ZELKOVA_MASTER_KEY_PROVIDER is "env"/);
    expect(await readDataKeys(store)).toEqual(before);
  });
});

describe('readNewMasterKeyProvider', () => {
  it('reads the ZELKOVA_NEW_MASTER_KEY variables, and names them in each error', async () => {
    const key = randomBytes(32);
    expect((await readNewMasterKeyProvider({ ZELKOVA_NEW_MASTER_KEY: key.toString('base64') })).keyRef).toBe(
      envMasterKeyProvider(key).keyRef,
    );
    await expect(readNewMasterKeyProvider({})).rejects.toThrow('The environment variable ZELKOVA_NEW_MASTER_KEY is not set.');
    await expect(readNewMasterKeyProvider({ ZELKOVA_NEW_MASTER_KEY: 'c2hvcnQ=' })).rejects.toThrow(
      'ZELKOVA_NEW_MASTER_KEY must be 32 bytes in Base64.',
    );
    await expect(readNewMasterKeyProvider({ ZELKOVA_NEW_MASTER_KEY_PROVIDER: 'aws-kms' })).rejects.toThrow(
      'ZELKOVA_NEW_MASTER_KEY_PROVIDER "aws-kms" is not known. Use env or gcp-kms.',
    );
    await expect(readNewMasterKeyProvider({ ZELKOVA_NEW_MASTER_KEY: key.toString('base64'), NODE_ENV: 'production' })).rejects.toThrow(
      'ZELKOVA_NEW_MASTER_KEY_PROVIDER is "env", and NODE_ENV is "production".',
    );
  });
});
