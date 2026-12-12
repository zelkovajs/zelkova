import { fakeKeyProvider } from '@zelkovajs/adapter-kit/testing';
import type { FakeKeyProvider } from '@zelkovajs/adapter-kit/testing';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ERROR_RULES, MIGRATE_ACTOR } from '../../src/contracts/index.js';
import type { AccountId, Clock } from '../../src/contracts/index.js';

import { decodeBlob, migrate, openSystemStore, rewrapMasterKey } from '../../src/store/index.js';
import type { MasterKeyProvider, OpenSystemStore } from '../../src/store/index.js';
import { fakeLogger, newHarness, readFakeLogs } from './support/harness.js';
import type { Harness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;
const DAY_MS = 86_400_000;
const ctx = { table: 'things', column: 'data_enc', rowId: 'row-1' };

/** A clock that moves only when a test moves it. */
function testClock(): Clock & { advance(ms: number): void } {
  let now = Date.parse('2026-12-01T00:00:00Z');
  return {
    now: () => new Date(now),
    setTimeout: () => ({ cancel() {} }),
    sleep: async () => {},
    advance(ms) {
      now += ms;
    },
  };
}

async function dataKeys(store: OpenSystemStore): Promise<{ id: string; retired: boolean }[]> {
  const { rows } = await sql<{ id: string; retired: boolean }>`
    select id, retired_at is not null as retired from data_keys order by id`.execute(store.db);
  return rows;
}

async function rotateEntries(store: OpenSystemStore): Promise<Awaited<ReturnType<typeof readFakeLogs>>> {
  return (await readFakeLogs(store)).filter((entry) => entry.meta?.['action'] === 'keys.rotate');
}

const keyIdOf = (blob: Buffer): string | undefined => decodeBlob(blob)?.keyId;

/**
 * Encrypts the value until a key other than `from` encrypts it. The first encryption
 * starts the check in the background, and the check then rotates or loads the key.
 */
async function encryptWithNewKey(store: OpenSystemStore, value: unknown, from: string): Promise<Buffer> {
  let blob: Buffer = Buffer.alloc(0);
  await vi.waitFor(async () => {
    blob = await store.crypto.encrypt(value, ctx);
    expect(keyIdOf(blob)).not.toBe(from);
  });
  return blob;
}

/** Gives a background check time to end, before a test checks that nothing changed. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));

describe('data key rotation', () => {
  let harness: Harness;
  let provider: FakeKeyProvider;
  let clock: ReturnType<typeof testClock>;
  const stores: OpenSystemStore[] = [];

  /** Opens a store on the database of the harness, with the fake key provider. */
  async function open(options: { masterKeyProvider?: MasterKeyProvider; rotation?: `${number}d` } = {}): Promise<OpenSystemStore> {
    const store = await openSystemStore({
      ...harness.options,
      masterKeyProvider: options.masterKeyProvider ?? provider,
      clock,
      settings: options.rotation === undefined ? {} : { dataKeyRotation: options.rotation },
    });
    store.attachLogger(fakeLogger);
    stores.push(store);
    return store;
  }

  beforeEach(async () => {
    harness = await newHarness();
    provider = fakeKeyProvider();
    clock = testClock();
    harness.options = { ...harness.options, masterKeyProvider: provider, clock };
    await migrate(harness.options);
  });

  afterEach(async () => {
    for (const store of stores.splice(0)) await store.close();
    await harness.pg.close();
  });

  it('acceptance 18: an active key older than store.dataKeyRotation makes a new key, retires the old one, and writes one keys.rotate entry', async () => {
    const store = await open();
    const [first] = await dataKeys(store);

    clock.advance(30 * DAY_MS);
    const blob = await encryptWithNewKey(store, 'after', first!.id);

    const keys = await dataKeys(store);
    expect(keys).toEqual([
      { id: first!.id, retired: true },
      { id: expect.stringMatching(/^dk_/), retired: false },
    ]);
    expect(keyIdOf(blob)).toBe(keys[1]!.id);
    expect(await rotateEntries(store)).toEqual([
      {
        kind: 'admin',
        accountId: MIGRATE_ACTOR,
        outcome: 'ok',
        meta: {
          action: 'keys.rotate',
          oldDataKey: first!.id,
          newDataKey: keys[1]!.id,
          masterKeyProvider: 'fake',
          masterKeyRef: 'fake-key',
        },
      },
    ]);
  });

  it('acceptance 6: rows written before and after a rotation both decrypt', async () => {
    const store = await open();
    const before = await store.crypto.encrypt({ n: 1 }, ctx);
    clock.advance(31 * DAY_MS);
    const after = await encryptWithNewKey(store, { n: 2 }, keyIdOf(before)!);

    expect(await store.crypto.decrypt(before, ctx)).toEqual({ n: 1 });
    expect(await store.crypto.decrypt(after, ctx)).toEqual({ n: 2 });

    // A restart unwraps the retired key and the active key.
    const restarted = await open();
    expect(await restarted.crypto.decrypt(before, ctx)).toEqual({ n: 1 });
    expect(keyIdOf(await restarted.crypto.encrypt('x', ctx))).toBe(keyIdOf(after));
  });

  it('writes an internal key with the new key after the rotation time, and reads an internal key of the old key', async () => {
    const store = await open();
    const [first] = await dataKeys(store);
    await store.internalKeys.create('test.old');
    const oldValue = await store.internalKeys.use('test.old');
    clock.advance(30 * DAY_MS + 1);
    await encryptWithNewKey(store, 'start the rotation', first!.id);
    await store.internalKeys.create('test.new');

    const { rows } = await sql<{ name: string; key_enc: Buffer }>`select name, key_enc from internal_keys order by name`.execute(store.db);
    const active = (await dataKeys(store)).find((key) => !key.retired)!.id;
    expect(keyIdOf(rows.find((row) => row.name === 'test.new')!.key_enc)).toBe(active);
    expect(keyIdOf(rows.find((row) => row.name === 'test.old')!.key_enc)).toBe(first!.id);

    expect(await store.internalKeys.use('test.old')).toBe(oldValue);
    expect(Buffer.from(await store.internalKeys.use('test.new'), 'base64')).toHaveLength(32);
  });

  it('does not wait for the check when it encrypts inside a transaction', async () => {
    const store = await open();
    const [first] = await dataKeys(store);
    clock.advance(30 * DAY_MS);
    // The embedded database has one connection, so a wait for the check would never end.
    const blob = await store.transaction(() => store.crypto.encrypt('in a transaction', ctx));
    expect(keyIdOf(blob)).toBe(first!.id);
    await encryptWithNewKey(store, 'after', first!.id);
  });

  it('honours the setting store.dataKeyRotation', async () => {
    const store = await open({ rotation: '7d' });
    const [first] = await dataKeys(store);
    clock.advance(6 * DAY_MS);
    await store.crypto.encrypt('x', ctx);
    await settle();
    expect(await dataKeys(store)).toHaveLength(1);
    clock.advance(DAY_MS);
    await encryptWithNewKey(store, 'x', first!.id);
    expect(await dataKeys(store)).toHaveLength(2);
  });

  it('encrypts with the key that it has while the key service is down, and tries the rotation again at most once a minute', async () => {
    const store = await open();
    const [first] = await dataKeys(store);
    clock.advance(30 * DAY_MS);
    provider.reachable = false;

    expect(keyIdOf(await store.crypto.encrypt('down', ctx))).toBe(first!.id);
    await vi.waitFor(() => expect(harness.lines.some((line) => line.includes('cannot check or rotate the data key'))).toBe(true));
    const calls = provider.calls();
    clock.advance(59_000);
    expect(keyIdOf(await store.crypto.encrypt('still down', ctx))).toBe(first!.id);
    await settle();
    expect(provider.calls()).toBe(calls);

    provider.reachable = true;
    clock.advance(1_000);
    await encryptWithNewKey(store, 'back', first!.id);
    expect(await rotateEntries(store)).toHaveLength(1);
  });

  it('reads the active key ID at most once a minute, and then loads the new key of a different instance', async () => {
    const a = await open();
    const b = await open();
    const [first] = await dataKeys(a);

    clock.advance(30 * DAY_MS);
    const fromA = await encryptWithNewKey(a, 'a', first!.id);
    // b loads the new key of a for a read, and its next check finds the new active key.
    expect(await b.crypto.decrypt(fromA, ctx)).toBe('a');
    expect(keyIdOf(await encryptWithNewKey(b, 'b', first!.id))).toBe(keyIdOf(fromA));
    expect(await rotateEntries(a)).toHaveLength(1);
  });

  it('two instances that rotate at once make one new key; the other instance loads the key of the winner', async () => {
    const a = await open();
    const [first] = await dataKeys(a);
    // b wraps its new key only after a rotated, so its retire of the old key changes no row.
    const racing: MasterKeyProvider = {
      id: provider.id,
      keyRef: provider.keyRef,
      unwrap: (wrapped) => provider.unwrap(wrapped),
      wrap: async (dataKey) => {
        await encryptWithNewKey(a, 'a rotates first', first!.id);
        return provider.wrap(dataKey);
      },
    };
    const b = await open({ masterKeyProvider: racing });
    clock.advance(30 * DAY_MS);

    const fromB = await encryptWithNewKey(b, 'b', first!.id);
    const keys = await dataKeys(a);
    expect(keys).toHaveLength(2);
    expect(keyIdOf(fromB)).toBe(keys.find((key) => !key.retired)!.id);
    expect(await rotateEntries(a)).toHaveLength(1);
  });

  it('does not rotate after a rewrap to a different master key, until the instance restarts with that key', async () => {
    const store = await open();
    const [first] = await dataKeys(store);
    const newKey = fakeKeyProvider({ keyRef: 'new-key' });
    await rewrapMasterKey({ ...harness.options, oldMasterKeyProvider: provider, newMasterKeyProvider: newKey, logger: fakeLogger });
    clock.advance(30 * DAY_MS);

    const calls = provider.calls();
    expect(keyIdOf(await store.crypto.encrypt('old instance', ctx))).toBe(first!.id);
    await settle();
    expect(provider.calls()).toBe(calls);
    expect(await dataKeys(store)).toHaveLength(1);

    const restarted = await open({ masterKeyProvider: newKey });
    await encryptWithNewKey(restarted, 'new instance', first!.id);
  });

  it('acceptance 19: a blob of a key that the instance did not load fails with source_unavailable while the key service is down', async () => {
    const a = await open();
    const b = await open();
    clock.advance(30 * DAY_MS);
    const fromA = await encryptWithNewKey(a, 'new key', (await dataKeys(a))[0]!.id);

    provider.reachable = false;
    const failure = await b.crypto.decrypt(fromA, ctx).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'source_unavailable', details: { source: 'key-service' } });
    // The code alone decides the retry rule, so the step retries.
    expect(ERROR_RULES.source_unavailable.retry).toBe('always');

    provider.reachable = true;
    expect(await b.crypto.decrypt(fromA, ctx)).toBe('new key');
  });

  it('fails with internal for a blob of a data key that does not exist', async () => {
    const store = await open();
    const blob = await store.crypto.encrypt('x', ctx);
    const forged = Buffer.from(blob);
    forged.write('dk_ZZZZZZZZZZZZZZZZZZZZZZZZZZ', 2, 'ascii');
    await expect(store.crypto.decrypt(forged, ctx)).rejects.toMatchObject({ code: 'internal' });
  });
});

describe('health of the key service', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await newHarness();
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  it('acceptance 17: two health checks within 60 seconds make one probe; masterKey is unavailable, and ok stays true', async () => {
    const provider = fakeKeyProvider();
    const clock = testClock();
    const options = { ...harness.options, masterKeyProvider: provider, clock };
    await migrate(options);
    const store = await openSystemStore(options);
    try {
      provider.reachable = false;
      const calls = provider.calls();
      expect(await store.health()).toEqual({ ok: true, checks: { database: 'ok', masterKey: 'unavailable', secretNotifications: 'ok', secretStore: 'ok' } });
      clock.advance(59_000);
      expect((await store.health()).checks['masterKey']).toBe('unavailable');
      expect(provider.calls()).toBe(calls + 1);

      // After 60 seconds, a check starts the next probe and gives the last result at once.
      provider.reachable = true;
      clock.advance(1_000);
      expect((await store.health()).checks['masterKey']).toBe('unavailable');
      await vi.waitFor(async () => expect((await store.health()).checks['masterKey']).toBe('ok'));
      expect(provider.calls()).toBe(calls + 2);
    } finally {
      await store.close();
    }
  });

  it('acceptance 14: while the key service is down, secret reads continue, and the health check reports it', async () => {
    const provider = fakeKeyProvider();
    const options = { ...harness.options, masterKeyProvider: provider };
    await migrate(options);
    const store = await openSystemStore(options);
    store.attachLogger(fakeLogger);
    try {
      harness.secretStore.set('vault/crm', 'value');
      harness.secretStore.set('vault/other', 'other');
      await store.secrets.put('connection.crm-db', 'connection', { ref: 'vault/crm' }, admin);
      provider.reachable = false;
      expect(await store.secrets.use('connection.crm-db')).toBe('value');
      await store.secrets.put('connection.other', 'connection', { ref: 'vault/other' }, admin);
      expect(await store.secrets.use('connection.other')).toBe('other');
      expect(await store.health()).toMatchObject({ ok: true, checks: { masterKey: 'unavailable' } });
    } finally {
      await store.close();
    }
  });
});
