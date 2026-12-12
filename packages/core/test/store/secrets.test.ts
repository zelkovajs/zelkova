import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { AccountId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import { envSecretStore, openSystemStore } from '../../src/store/index.js';
import type { AdminLogWriter, OpenSystemStore, StoreContribution } from '../../src/store/index.js';
import { fakeLogger, fakeLoggerContribution, newHarness, openMigrated, readFakeLogs } from './support/harness.js';
import type { Harness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;

const adapterReferences: StoreContribution = {
  module: 'access',
  migrations: [],
  secretReferences: () => ({ 'connection.crm-db': ['adapter:crm-db'] }),
};

/** Reads each text and each binary value in the database, from each table. */
async function everyStoredValue(store: OpenSystemStore): Promise<{ plain: string[]; binary: Buffer[] }> {
  const { rows: columns } = await sql<{ table_name: string; column_name: string; data_type: string }>`
    select table_name, column_name, data_type from information_schema.columns where table_schema = 'public'`.execute(store.db);
  const plain: string[] = [];
  const binary: Buffer[] = [];
  for (const column of columns) {
    const { rows } = await sql<{ v: unknown }>`select ${sql.ref(column.column_name)} as v from ${sql.table(column.table_name)}`.execute(store.db);
    for (const { v } of rows) {
      if (v === null) continue;
      if (Buffer.isBuffer(v)) binary.push(v);
      else plain.push(typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  return { plain, binary };
}

/** PGlite sends a notification after the commit, on a later turn of the event loop. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

describe('SecretStore', () => {
  let harness: Harness;
  let store: OpenSystemStore;

  beforeEach(async () => {
    harness = await newHarness([fakeLoggerContribution, adapterReferences]);
    store = await openMigrated(harness);
  });

  afterEach(async () => {
    await store.close();
    await harness.pg.close();
  });

  it('stores the reference, uses the value from the secret store, replaces, lists and deletes a secret', async () => {
    harness.secretStore.set('vault/openai', 'sk-first');
    harness.secretStore.set('vault/openai-2', 'sk-second');
    await store.secrets.put('model.openai', 'model', { ref: 'vault/openai' }, admin);
    expect(await store.secrets.use('model.openai')).toBe('sk-first');

    await store.secrets.put('model.openai', 'model', { ref: 'vault/openai-2' }, admin);
    expect(await store.secrets.use('model.openai')).toBe('sk-second');

    const list = await store.secrets.list();
    expect(list).toEqual([
      {
        name: 'model.openai',
        kind: 'model',
        ref: 'vault/openai-2',
        usedBy: [],
        updatedAt: expect.any(String),
        updatedBy: admin,
        hasValue: true,
        lastRead: { at: expect.any(String), code: null, reason: null },
      },
    ]);

    await store.secrets.delete('model.openai', admin);
    await expect(store.secrets.use('model.openai')).rejects.toMatchObject({ code: 'not_found' });
    await expect(store.secrets.delete('model.openai', admin)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('writes an admin entry with the name, the reference and the actor in the transaction of each put and delete', async () => {
    await store.secrets.put('model.openai', 'model', { ref: 'vault/openai' }, admin);
    await store.secrets.delete('model.openai', admin);
    const meta = { secret: 'model.openai', secretKind: 'model', ref: 'vault/openai' };
    expect(await readFakeLogs(store)).toEqual([
      { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.put', ...meta } },
      { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.delete', ...meta } },
    ]);
  });

  it('rolls back the change when the admin entry fails', async () => {
    const failing: AdminLogWriter = {
      async writeInTx() {
        throw new Error('the logs table is not available');
      },
    };
    store.attachLogger(failing);
    await expect(store.secrets.put('model.openai', 'model', { ref: 'vault/openai' }, admin)).rejects.toThrow('not available');
    expect(await store.secrets.list()).toEqual([]);
  });

  it('refuses put, delete and reload before a logger is attached', async () => {
    const bare = await openSystemStore(harness.options);
    try {
      await expect(bare.secrets.put('model.a', 'model', { ref: 'vault/a' }, admin)).rejects.toMatchObject({ code: 'internal' });
      await expect(bare.secrets.reload(admin)).rejects.toMatchObject({ code: 'internal' });
      expect(await bare.secrets.list()).toEqual([]);
    } finally {
      await bare.close();
    }
  });

  it('acceptance 9: the delete of a secret that adapter:crm-db references fails with conflict and names the adapter', async () => {
    harness.secretStore.set('vault/crm', 'postgres://crm');
    await store.secrets.put('connection.crm-db', 'connection', { ref: 'vault/crm' }, admin);

    const failure = await store.secrets.delete('connection.crm-db', admin).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ZelkovaError);
    expect((failure as ZelkovaError).code).toBe('conflict');
    expect((failure as ZelkovaError).details).toMatchObject({ usedBy: ['adapter:crm-db'] });
    expect((failure as ZelkovaError).message).toContain('adapter:crm-db');
    expect(await store.secrets.use('connection.crm-db')).toBe('postgres://crm');
    expect((await store.secrets.list())[0]?.usedBy).toEqual(['adapter:crm-db']);
  });

  it('acceptance 12: the value appears in no log entry, API response and no column of any table', async () => {
    const marker = 'MARKER-7f3a9c-secret-value';
    harness.secretStore.set('vault/anthropic', marker);
    await store.secrets.put('model.anthropic', 'model', { ref: 'vault/anthropic' }, admin);
    expect(await store.secrets.use('model.anthropic')).toBe(marker);
    const list = await store.secrets.list();
    expect(await store.secrets.reload(admin)).toEqual([]);

    const stored = await everyStoredValue(store);
    // A value is in no column at all, also not encrypted: an encrypted copy differs from the marker.
    expect(stored.plain.join('\n')).not.toContain(marker);
    for (const bytes of stored.binary) expect(bytes.includes(Buffer.from(marker))).toBe(false);
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from secrets`.execute(store.db);
    expect(rows[0]?.n).toBe(0);

    await store.secrets.delete('model.anthropic', admin);
    const afterDelete = await everyStoredValue(store);

    expect(JSON.stringify(list)).not.toContain(marker);
    expect(JSON.stringify(await readFakeLogs(store))).not.toContain(marker);
    expect(JSON.stringify(await store.secrets.list())).not.toContain(marker);
    expect(JSON.stringify(await store.info())).not.toContain(marker);
    expect(JSON.stringify(await store.health())).not.toContain(marker);
    expect(JSON.stringify(store.secretStoreStatus())).not.toContain(marker);
    expect(afterDelete.plain.join('\n')).not.toContain(marker);
    expect(harness.lines.join('\n')).not.toContain(marker);
  });

  it('gives source_unavailable with the code of the last read for a reference with no good read', async () => {
    await store.secrets.put('model.openai', 'model', { ref: 'vault/missing' }, admin);
    await expect(store.secrets.use('model.openai')).rejects.toMatchObject({
      code: 'source_unavailable',
      details: { secret: 'model.openai', reason: 'not_found' },
    });
    expect((await store.secrets.list())[0]).toMatchObject({ hasValue: false, lastRead: { code: 'not_found' } });
  });

  it('refuses a reference that the adapter refuses, and writes nothing', async () => {
    await expect(store.secrets.put('model.openai', 'model', { ref: '' }, admin)).rejects.toMatchObject({ code: 'invalid_input' });
    const refusing = await openSystemStore({
      ...harness.options,
      secretStore: { ...fakeSecretStore(), validate: () => { throw new ZelkovaError('invalid_input', 'A wrong form.'); } },
    });
    refusing.attachLogger(fakeLogger);
    try {
      await expect(refusing.secrets.put('model.openai', 'model', { ref: 'bad' }, admin)).rejects.toMatchObject({ code: 'invalid_input' });
    } finally {
      await refusing.close();
    }
    expect(await store.secrets.list()).toEqual([]);
    expect(await readFakeLogs(store)).toEqual([]);
  });

  it('acceptance 24: the env store refuses the reference ZELKOVA_MASTER_KEY, and writes no row', async () => {
    const envStore = await openSystemStore({
      ...harness.options,
      secretStore: envSecretStore({ ZELKOVA_MASTER_KEY: 'a-master-key', ZELKOVA_SECRET__CRM_DB: 'postgres://crm' }),
    });
    envStore.attachLogger(fakeLogger);
    try {
      await expect(envStore.secrets.put('connection.crm-db', 'connection', { ref: 'ZELKOVA_MASTER_KEY' }, admin)).rejects.toMatchObject({
        code: 'invalid_input',
      });
      expect(await envStore.secrets.list()).toEqual([]);
      await envStore.secrets.put('connection.crm-db', 'connection', { ref: 'ZELKOVA_SECRET__CRM_DB' }, admin);
      expect(await envStore.secrets.use('connection.crm-db')).toBe('postgres://crm');
    } finally {
      await envStore.close();
    }
  });

  it('accepts a secret name with a dot and refuses a name that does not match the name rule', async () => {
    harness.secretStore.set('vault/slack', 'client-secret');
    await store.secrets.put('identity.link.slack', 'adapter', { ref: 'vault/slack' }, admin);
    expect(await store.secrets.use('identity.link.slack')).toBe('client-secret');

    for (const name of ['Model.OpenAI', 'model..openai', 'model.', '.model', 'model openai', `model.${'a'.repeat(64)}`]) {
      await expect(store.secrets.put(name, 'model', { ref: 'vault/slack' }, admin)).rejects.toMatchObject({
        code: 'invalid_input',
        message: expect.stringContaining('Each part starts with a lowercase letter'),
        details: { secret: name },
      });
    }
    expect((await store.secrets.list()).map((secret) => secret.name)).toEqual(['identity.link.slack']);
    expect(await readFakeLogs(store)).toHaveLength(1);
  });

  it('still lists and deletes a stored reference whose name does not match the name rule', async () => {
    // A row from before the name rule. `put` now refuses this name, so the test writes the row directly.
    const name = 'Legacy Name';
    await store.db.insertInto('secret_refs').values({ name, kind: 'model', ref: 'vault/x', updated_at: new Date(), updated_by: admin }).execute();

    expect((await store.secrets.list()).map((secret) => secret.name)).toEqual([name]);
    await expect(store.secrets.use(name)).rejects.toMatchObject({ code: 'source_unavailable' });
    await expect(store.secrets.put(name, 'model', { ref: 'vault/y' }, admin)).rejects.toMatchObject({ code: 'invalid_input' });
    await store.secrets.delete(name, admin);
    expect(await store.secrets.list()).toEqual([]);
  });

  it('refuses an unknown kind, also the kind internal', async () => {
    await expect(store.secrets.put('x', 'other' as never, { ref: 'v' }, admin)).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(store.secrets.put('x', 'internal' as never, { ref: 'v' }, admin)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('reads a changed reference on another instance through NOTIFY zelkova_secrets, and tells each onChange listener once', async () => {
    harness.secretStore.set('vault/a', 'old');
    harness.secretStore.set('vault/b', 'new');
    const other = await openSystemStore(harness.options);
    other.attachLogger(fakeLogger);
    try {
      await store.secrets.put('model.openai', 'model', { ref: 'vault/a' }, admin);
      await settle();
      expect(await other.secrets.use('model.openai')).toBe('old');
      const seen: string[] = [];
      other.onSecretChange(() => {
        throw new Error('A bad listener.');
      });
      const remove = other.secrets.onChange((name) => seen.push(name));

      await store.secrets.put('model.openai', 'model', { ref: 'vault/b' }, admin);
      await settle();
      expect(await other.secrets.use('model.openai')).toBe('new');
      expect(seen).toEqual(['model.openai']);

      remove();
      await store.secrets.delete('model.openai', admin);
      await settle();
      await expect(other.secrets.use('model.openai')).rejects.toMatchObject({ code: 'not_found' });
      expect(seen).toHaveLength(1);
    } finally {
      await other.close();
    }
  });

  it('makes one read for a put on the instance of the put, and still reads the put of a different instance', async () => {
    harness.secretStore.set('vault/a', 'one');
    harness.secretStore.set('vault/b', 'two');
    const reads = (): number => harness.secretStore.calls().filter((call) => call === 'read').length;
    const other = await openSystemStore(harness.options);
    other.attachLogger(fakeLogger);
    try {
      const before = reads();
      await store.secrets.put('model.openai', 'model', { ref: 'vault/a' }, admin);
      await settle();
      // One read on this instance, and one on the other instance through its listener.
      expect(reads() - before).toBe(2);

      await other.secrets.put('model.openai', 'model', { ref: 'vault/b' }, admin);
      await settle();
      expect(reads() - before).toBe(4);
      expect(await store.secrets.use('model.openai')).toBe('two');
    } finally {
      await other.close();
    }
  });

  it('reloads every reference on each instance, and the instance of the reload reads once', async () => {
    harness.secretStore.set('vault/a', 'one');
    await store.secrets.put('model.openai', 'model', { ref: 'vault/a' }, admin);
    const other = await openSystemStore(harness.options);
    other.attachLogger(fakeLogger);
    try {
      expect(await other.secrets.use('model.openai')).toBe('one');
      const seen: string[] = [];
      other.onSecretChange((name) => seen.push(name));
      harness.secretStore.set('vault/a', 'two');
      const reads = harness.secretStore.calls().filter((call) => call === 'read').length;

      expect(await store.secrets.reload(admin)).toEqual(['model.openai']);
      expect(await store.secrets.use('model.openai')).toBe('two');
      await settle();

      // Acceptance 8 needs two processes. Here both stores share one fake, so the other store uses the new value at once.
      expect(await other.secrets.use('model.openai')).toBe('two');
      expect(seen).toEqual(['model.openai']);
      // One read for the reload and one for the other store. The store of the reload ignores its own notification.
      expect(harness.secretStore.calls().filter((call) => call === 'read').length - reads).toBe(2);
      expect((await readFakeLogs(store)).at(-1)).toEqual({ kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.reload' } });
    } finally {
      await other.close();
    }
  });

  it('fails a reload with the code of a whole failure, and then sends no NOTIFY and writes no admin entry', async () => {
    harness.secretStore.set('vault/a', 'one');
    await store.secrets.put('model.openai', 'model', { ref: 'vault/a' }, admin);
    const entries = (await readFakeLogs(store)).length;
    harness.secretStore.reachable = false;

    await expect(store.secrets.reload(admin)).rejects.toMatchObject({ code: 'source_unavailable' });

    expect(await readFakeLogs(store)).toHaveLength(entries);
    expect(await store.secrets.use('model.openai')).toBe('one');
    expect((await store.secrets.list())[0]?.lastRead?.code).toBe('source_unavailable');
  });
});

describe('the watch of the secrets', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await newHarness([fakeLoggerContribution, adapterReferences]);
    const writer = await openMigrated(harness);
    await writer.db
      .insertInto('secret_refs')
      .values([
        { name: 'connection.crm-db', kind: 'connection', ref: 'vault/crm', updated_at: new Date(), updated_by: admin },
        { name: 'model.openai', kind: 'model', ref: 'vault/missing', updated_at: new Date(), updated_by: admin },
      ])
      .execute();
    await writer.close();
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  const reads = (): number => harness.secretStore.calls().filter((call) => call === 'read').length;

  it('acceptance 20 and 27: a new revision reads again and tells onChange once; no new revision makes no read', async () => {
    harness.secretStore.set('vault/crm', 'postgres://old');
    const clock = manualClock();
    const store = await openSystemStore({ ...harness.options, clock });
    try {
      // Acceptance 27: the startup read gives not_found for the missing reference only.
      expect(await store.secrets.use('connection.crm-db')).toBe('postgres://old');
      await expect(store.secrets.use('model.openai')).rejects.toMatchObject({ details: { reason: 'not_found' } });
      expect(reads()).toBe(1);
      clock.advance(15 * 60_000);
      await settle();
      expect(reads()).toBe(1);

      const seen: string[] = [];
      store.secrets.onChange((name) => seen.push(name));
      harness.secretStore.set('vault/crm', 'postgres://new');
      clock.advance(15 * 60_000);
      await settle();
      expect(seen).toEqual(['connection.crm-db']);
      expect(await store.secrets.use('connection.crm-db')).toBe('postgres://new');
      expect(reads()).toBe(2);

      clock.advance(15 * 60_000);
      await settle();
      expect(reads()).toBe(2);
      expect(seen).toEqual(['connection.crm-db']);
    } finally {
      await store.close();
    }
  });

  it('acceptance 21: the old value stays in use while the store is not reachable, and the next check reads every reference', async () => {
    harness.secretStore.set('vault/crm', 'postgres://crm');
    const clock = manualClock();
    const store = await openSystemStore({ ...harness.options, clock });
    try {
      harness.secretStore.reachable = false;
      clock.advance(15 * 60_000);
      await settle();
      expect(await store.secrets.use('connection.crm-db')).toBe('postgres://crm');
      const before = reads();

      harness.secretStore.reachable = true;
      clock.advance(15 * 60_000);
      await settle();
      expect(reads()).toBe(before + 1);
      expect(await store.secrets.use('connection.crm-db')).toBe('postgres://crm');
    } finally {
      await store.close();
    }
  });

  it('acceptance 22: the store starts while the secret store is not reachable, and the health check makes no call', async () => {
    harness.secretStore.reachable = false;
    const store = await openSystemStore(harness.options);
    try {
      await expect(store.secrets.use('connection.crm-db')).rejects.toMatchObject({
        code: 'source_unavailable',
        details: { reason: 'source_unavailable' },
      });
      const calls = harness.secretStore.calls().length;
      const health = await store.health();
      expect(health.ok).toBe(true);
      expect(health.checks['secretStore']).toBe('unavailable');
      expect(harness.secretStore.calls()).toHaveLength(calls);
      expect(store.secretStoreStatus()).toMatchObject({ id: 'fake', state: 'unavailable', code: 'source_unavailable' });
    } finally {
      await store.close();
    }
  });
});
