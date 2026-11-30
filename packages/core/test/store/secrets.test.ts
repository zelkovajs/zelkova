import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { AccountId } from '../../src/contracts/index.js';

import { openSystemStore } from '../../src/store/index.js';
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

  it('stores, uses, replaces, lists and deletes a secret', async () => {
    await store.secrets.put('model.openai', 'model', 'sk-first', admin);
    expect(await store.secrets.use('model.openai')).toBe('sk-first');

    await store.secrets.put('model.openai', 'model', 'sk-second', admin);
    expect(await store.secrets.use('model.openai')).toBe('sk-second');

    const list = await store.secrets.list();
    expect(list).toEqual([
      { name: 'model.openai', kind: 'model', usedBy: [], updatedAt: expect.any(String), updatedBy: admin },
    ]);
    expect(new Date(list[0]!.updatedAt).toISOString()).toBe(list[0]!.updatedAt);

    await store.secrets.delete('model.openai', admin);
    await expect(store.secrets.use('model.openai')).rejects.toMatchObject({ code: 'not_found' });
    await expect(store.secrets.delete('model.openai', admin)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('writes an admin entry with the name and the actor in the transaction of each put and delete', async () => {
    await store.secrets.put('model.openai', 'model', 'sk-value', admin);
    await store.secrets.delete('model.openai', admin);
    expect(await readFakeLogs(store)).toEqual([
      { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.put', secret: 'model.openai', secretKind: 'model' } },
      { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.delete', secret: 'model.openai', secretKind: 'model' } },
    ]);
  });

  it('rolls back the change when the admin entry fails', async () => {
    const failing: AdminLogWriter = {
      async writeInTx() {
        throw new Error('the logs table is not available');
      },
    };
    store.attachLogger(failing);
    await expect(store.secrets.put('model.openai', 'model', 'sk-value', admin)).rejects.toThrow('not available');
    expect(await store.secrets.list()).toEqual([]);
  });

  it('refuses put and delete before a logger is attached', async () => {
    const bare = await openSystemStore(harness.options);
    try {
      await expect(bare.secrets.put('a', 'internal', 'v', admin)).rejects.toMatchObject({ code: 'internal' });
      expect(await bare.secrets.list()).toEqual([]);
    } finally {
      await bare.close();
    }
  });

  it('acceptance 9: the delete of a secret that adapter:crm-db references fails with conflict and names the adapter', async () => {
    await store.secrets.put('connection.crm-db', 'connection', 'postgres://crm', admin);

    const failure = await store.secrets.delete('connection.crm-db', admin).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ZelkovaError);
    expect((failure as ZelkovaError).code).toBe('conflict');
    expect((failure as ZelkovaError).details).toMatchObject({ usedBy: ['adapter:crm-db'] });
    expect((failure as ZelkovaError).message).toContain('adapter:crm-db');
    expect(await store.secrets.use('connection.crm-db')).toBe('postgres://crm');
    expect((await store.secrets.list())[0]?.usedBy).toEqual(['adapter:crm-db']);
  });

  it('acceptance 12: the value appears in no log entry, API response or plain column', async () => {
    const marker = 'MARKER-7f3a9c-secret-value';
    await store.secrets.put('model.anthropic', 'model', marker, admin);
    expect(await store.secrets.use('model.anthropic')).toBe(marker);
    const list = await store.secrets.list();

    const stored = await everyStoredValue(store);
    expect(stored.plain.join('\n')).not.toContain(marker);
    for (const bytes of stored.binary) expect(bytes.includes(Buffer.from(marker))).toBe(false);

    await store.secrets.delete('model.anthropic', admin);
    const afterDelete = await everyStoredValue(store);

    expect(JSON.stringify(list)).not.toContain(marker);
    expect(JSON.stringify(await readFakeLogs(store))).not.toContain(marker);
    expect(JSON.stringify(await store.secrets.list())).not.toContain(marker);
    expect(JSON.stringify(await store.info())).not.toContain(marker);
    expect(JSON.stringify(await store.health())).not.toContain(marker);
    expect(afterDelete.plain.join('\n')).not.toContain(marker);
    expect(harness.lines.join('\n')).not.toContain(marker);
  });

  it('clears the cache of another instance through NOTIFY zelkova_secrets', async () => {
    const other = await openSystemStore(harness.options);
    other.attachLogger(fakeLogger);
    try {
      await store.secrets.put('model.openai', 'model', 'old', admin);
      expect(await other.secrets.use('model.openai')).toBe('old');

      await store.secrets.put('model.openai', 'model', 'new', admin);
      // PGlite sends the notification after the commit, on the next turn of the event loop.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await other.secrets.use('model.openai')).toBe('new');
    } finally {
      await other.close();
    }
  });

  it('calls each onSecretChange listener with the name, after the cache forgets the old value', async () => {
    const other = await openSystemStore(harness.options);
    other.attachLogger(fakeLogger);
    try {
      await store.secrets.put('model.openai', 'model', 'old', admin);
      expect(await other.secrets.use('model.openai')).toBe('old');
      const seen: Array<[string, string]> = [];
      other.onSecretChange(() => {
        throw new Error('A bad listener.');
      });
      const remove = other.onSecretChange((name) => {
        void other.secrets.use(name).then((value) => seen.push([name, value]));
      });

      await store.secrets.put('model.openai', 'model', 'new', admin);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toEqual([['model.openai', 'new']]);

      remove();
      await store.secrets.put('model.openai', 'model', 'newer', admin);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toHaveLength(1);
    } finally {
      await other.close();
    }
  });

  it('keeps a value in the cache for the cache time', async () => {
    let now = Date.parse('2026-11-26T00:00:00Z');
    const clock = { now: () => new Date(now), setTimeout: () => ({ cancel() {} }), sleep: async () => {} };
    const cached = await openSystemStore({ ...harness.options, clock, settings: { secretCacheTtl: '60s' } });
    cached.attachLogger(fakeLogger);
    try {
      await cached.secrets.put('model.openai', 'model', 'first', admin);
      expect(await cached.secrets.use('model.openai')).toBe('first');
      // A change that sends no notification shows how long the cache keeps the value.
      const blob = await cached.crypto.encrypt('second', { table: 'secrets', column: 'value_enc', rowId: 'model.openai' });
      await sql`update secrets set value_enc = ${blob} where name = 'model.openai'`.execute(cached.db);

      now += 59_000;
      expect(await cached.secrets.use('model.openai')).toBe('first');
      now += 2_000;
      expect(await cached.secrets.use('model.openai')).toBe('second');
    } finally {
      await cached.close();
    }
  });

  it('accepts a secret name with a dot and refuses a name that does not match the name rule', async () => {
    await store.secrets.put('identity.link.slack', 'adapter', 'client-secret', admin);
    expect(await store.secrets.use('identity.link.slack')).toBe('client-secret');

    for (const name of ['Model.OpenAI', 'model..openai', 'model.', '.model', 'model openai', `model.${'a'.repeat(64)}`]) {
      await expect(store.secrets.put(name, 'model', 'v', admin)).rejects.toMatchObject({
        code: 'invalid_input',
        message: expect.stringContaining('Each part starts with a lowercase letter'),
        details: { secret: name },
      });
    }
    expect((await store.secrets.list()).map((secret) => secret.name)).toEqual(['identity.link.slack']);
    expect(await readFakeLogs(store)).toHaveLength(1);
  });

  it('still lists, uses and deletes a stored secret whose name does not match the name rule', async () => {
    // A row from before the name rule. `put` now refuses this name, so the test writes the row directly.
    const name = 'Legacy Name';
    const valueEnc = await store.crypto.encrypt('old-value', { table: 'secrets', column: 'value_enc', rowId: name });
    await store.db
      .insertInto('secrets')
      .values({ name, kind: 'model', value_enc: valueEnc, updated_at: new Date(), updated_by: admin })
      .execute();

    expect((await store.secrets.list()).map((secret) => secret.name)).toEqual([name]);
    expect(await store.secrets.use(name)).toBe('old-value');
    await expect(store.secrets.put(name, 'model', 'new-value', admin)).rejects.toMatchObject({ code: 'invalid_input' });
    await store.secrets.delete(name, admin);
    expect(await store.secrets.list()).toEqual([]);
  });

  it('refuses an unknown kind', async () => {
    await expect(store.secrets.put('x', 'other' as never, 'v', admin)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
