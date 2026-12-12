import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MIGRATE_ACTOR } from '../../src/contracts/index.js';
import type { AccountId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import { envMasterKeyProvider, envSecretStore, migrate, openSystemStore, purgeStoredSecrets, rewrapMasterKey } from '../../src/store/index.js';
import type { OpenSystemStore, StoreOptions } from '../../src/store/index.js';
import { fakeLogger, fakeLoggerContribution, newHarness, readFakeLogs } from './support/harness.js';
import type { Harness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;
const CRM = 'connection.crm-db';

/** PGlite sends a notification after the commit, on a later turn of the event loop. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

/** Each text and each binary value of each column of each table. */
async function everyStoredValue(store: OpenSystemStore): Promise<{ plain: string[]; binary: Buffer[] }> {
  const { rows: columns } = await sql<{ table_name: string; column_name: string }>`
    select table_name, column_name from information_schema.columns where table_schema = 'public'`.execute(store.db);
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

async function secretRows(store: OpenSystemStore): Promise<{ name: string; kind: string; value_enc: Buffer; updated_at: Date }[]> {
  return store.db.selectFrom('secrets').select(['name', 'kind', 'value_enc', 'updated_at']).orderBy('name').execute() as never;
}

describe('the database secret store', () => {
  let harness: Harness;
  let options: StoreOptions;
  let store: OpenSystemStore;

  beforeEach(async () => {
    harness = await newHarness();
    options = { ...harness.options, secretStore: 'database' };
    await migrate(options);
    store = await openSystemStore(options);
    store.attachLogger(fakeLogger);
  });

  afterEach(async () => {
    await store.close();
    await harness.pg.close();
  });

  it('acceptance 34: stores the value encrypted, lists the name as the reference, and refuses a ref', async () => {
    const marker = 'MARKER-database-store-value';
    await store.secrets.put(CRM, 'connection', { value: marker }, admin);

    expect(await store.secrets.use(CRM)).toBe(marker);
    const list = await store.secrets.list();
    expect(list).toEqual([
      {
        name: CRM,
        kind: 'connection',
        ref: CRM,
        usedBy: [],
        updatedAt: expect.any(String),
        updatedBy: admin,
        hasValue: true,
        lastRead: { at: expect.any(String), code: null, reason: null },
      },
    ]);
    expect(store.secretStoreStatus()).toMatchObject({ id: 'database', state: 'ok' });

    // The value is in no column as plain text, and no log entry, line or response holds it.
    const stored = await everyStoredValue(store);
    expect(stored.plain.join('\n')).not.toContain(marker);
    for (const bytes of stored.binary) expect(bytes.includes(Buffer.from(marker))).toBe(false);
    expect(JSON.stringify(list)).not.toContain(marker);
    expect(JSON.stringify(await readFakeLogs(store))).not.toContain(marker);
    expect(JSON.stringify(await store.info())).not.toContain(marker);
    expect(JSON.stringify(await store.health())).not.toContain(marker);
    expect(harness.lines.join('\n')).not.toContain(marker);
    expect(await readFakeLogs(store)).toEqual([
      { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.put', secret: CRM, secretKind: 'connection', ref: CRM } },
    ]);

    // A ref, a ref with a value, and an empty value write nothing.
    const entries = (await readFakeLogs(store)).length;
    for (const source of [{ ref: 'vault/crm' }, { ref: 'vault/crm', value: 'x' }, { value: '' }]) {
      await expect(store.secrets.put('connection.other-db', 'connection', source as never, admin)).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect((await store.secrets.list()).map((secret) => secret.name)).toEqual([CRM]);
    expect(await readFakeLogs(store)).toHaveLength(entries);
  });

  it('refuses the name of an internal key with conflict, and writes nothing', async () => {
    const internal = await store.crypto.encrypt('internal-value', { table: 'secrets', column: 'value_enc', rowId: 'identity.auth-secret' });
    await sql`insert into secrets (name, kind, value_enc, updated_by) values ('identity.auth-secret', 'internal', ${internal}, ${MIGRATE_ACTOR})`.execute(store.db);

    await expect(store.secrets.put('identity.auth-secret', 'connection', { value: 'new' }, admin)).rejects.toMatchObject({ code: 'conflict' });

    expect(await store.secrets.list()).toEqual([]);
    expect(await readFakeLogs(store)).toEqual([]);
    const rows = await secretRows(store);
    expect(rows.map((row) => row.kind)).toEqual(['internal']);
    expect(rows[0]!.value_enc.equals(internal)).toBe(true);
  });

  it('replaces a value, and the delete removes the row of secrets too', async () => {
    await store.secrets.put(CRM, 'connection', { value: 'first' }, admin);
    await store.secrets.put(CRM, 'connection', { value: 'second' }, admin);
    expect(await store.secrets.use(CRM)).toBe('second');

    await store.secrets.delete(CRM, admin);
    await expect(store.secrets.use(CRM)).rejects.toMatchObject({ code: 'not_found' });
    expect(await secretRows(store)).toEqual([]);
  });

  it('acceptance 35: a value that one instance puts reaches a second instance at its next check, without a notification', async () => {
    await store.secrets.put(CRM, 'connection', { value: 'old' }, admin);
    const clock = manualClock(new Date());
    // B gets no notification: its listener drops each one.
    const deaf: StoreOptions['connection'] = {
      ...options.connection,
      listen: (channel, handlers) => options.connection.listen(channel, { ...handlers, onNotify: () => {} }),
    };
    const other = await openSystemStore({ ...options, connection: deaf, clock });
    try {
      expect(await other.secrets.use(CRM)).toBe('old');
      const seen: string[] = [];
      other.secrets.onChange((name) => seen.push(name));

      await store.secrets.put(CRM, 'connection', { value: 'new' }, admin);
      await settle();
      expect(await other.secrets.use(CRM)).toBe('old');

      clock.advance(15 * 60_000);
      await settle();
      expect(await other.secrets.use(CRM)).toBe('new');
      expect(seen).toEqual([CRM]);

      // A second check with no new revision changes nothing.
      clock.advance(15 * 60_000);
      await settle();
      expect(seen).toEqual([CRM]);
    } finally {
      await other.close();
    }
  });

  it('a value that one instance puts reaches a second instance at once through the notification', async () => {
    const other = await openSystemStore(options);
    try {
      await store.secrets.put(CRM, 'connection', { value: 'now' }, admin);
      await settle();
      expect(await other.secrets.use(CRM)).toBe('now');
    } finally {
      await other.close();
    }
  });

  it('acceptance 36: a value survives zelkova keys rewrap, and no row of secrets changes', async () => {
    await store.secrets.put(CRM, 'connection', { value: 'kept-value' }, admin);
    const before = await secretRows(store);
    await store.close();

    const newKey = envMasterKeyProvider(randomBytes(32));
    await rewrapMasterKey({
      connection: options.connection,
      oldMasterKeyProvider: options.masterKeyProvider,
      newMasterKeyProvider: newKey,
      logger: fakeLogger,
      contributions: [fakeLoggerContribution],
      nodeEnv: 'test',
    });

    store = await openSystemStore({ ...options, masterKeyProvider: newKey });
    store.attachLogger(fakeLogger);
    expect(await store.secrets.use(CRM)).toBe('kept-value');
    expect(await secretRows(store)).toEqual(before);
  });
});

describe('the upgrade from v0.8.0 with the database store', () => {
  let harness: Harness;
  const V080_VALUE = 'postgres://crm:MARKER-v080@crm/db';

  beforeEach(async () => {
    harness = await newHarness();
    await migrate(harness.options);
    // The table `secrets` holds a value as v0.8.0 wrote it, and `secret_refs` holds no row for it.
    const writer = await openSystemStore({ ...harness.options, secretStore: undefined });
    try {
      const valueEnc = await writer.crypto.encrypt(V080_VALUE, { table: 'secrets', column: 'value_enc', rowId: CRM });
      await sql`insert into secrets (name, kind, value_enc, updated_by) values (${CRM}, 'connection', ${valueEnc}, ${MIGRATE_ACTOR})`.execute(writer.db);
    } finally {
      await writer.close();
    }
    await migrate(harness.options);
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  it('acceptance 38: zelkova migrate adds the reference, the instance reads the value, and purge refuses', async () => {
    const store = await openSystemStore({ ...harness.options, secretStore: 'database' });
    try {
      expect(await store.db.selectFrom('secret_refs').select(['name', 'kind', 'ref', 'updated_by']).execute()).toEqual([
        { name: CRM, kind: 'connection', ref: CRM, updated_by: MIGRATE_ACTOR },
      ]);
      expect(await store.secrets.use(CRM)).toBe(V080_VALUE);
    } finally {
      await store.close();
    }

    await expect(purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger })).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining(CRM),
      details: { reason: 'database_store', secrets: [CRM] },
    });
    const reader = await openSystemStore({ ...harness.options, secretStore: undefined });
    try {
      expect((await reader.db.selectFrom('secrets').select('name').execute()).map((row) => row.name)).toEqual([CRM]);
    } finally {
      await reader.close();
    }

    // A second migrate adds no row.
    await migrate(harness.options);
    const again = await openSystemStore({ ...harness.options, secretStore: undefined });
    try {
      expect(await again.db.selectFrom('secret_refs').select('name').execute()).toHaveLength(1);
    } finally {
      await again.close();
    }
  });

  it('a running instance reads a reference that a later zelkova migrate adds, through the notification', async () => {
    const store = await openSystemStore({ ...harness.options, secretStore: 'database' });
    try {
      // A v0.8.0 instance writes a new name during the rollout. It has no reference yet.
      const valueEnc = await store.crypto.encrypt('new-v080-value', { table: 'secrets', column: 'value_enc', rowId: 'model.openai' });
      await sql`insert into secrets (name, kind, value_enc, updated_by) values ('model.openai', 'model', ${valueEnc}, ${MIGRATE_ACTOR})`.execute(store.db);
      await expect(store.secrets.use('model.openai')).rejects.toMatchObject({ code: 'not_found' });

      await migrate(harness.options);
      await settle();
      expect(await store.secrets.use('model.openai')).toBe('new-v080-value');
    } finally {
      await store.close();
    }
  });

  it('acceptance 39: an instance with the env store makes no read of the reference, and lists invalid_input', async () => {
    const env = envSecretStore({ ZELKOVA_SECRET__CRM_DB: 'from-env' });
    const refs: string[][] = [];
    const counted = { ...env, read: (list: readonly string[]) => (refs.push([...list]), env.read(list)) };
    const store = await openSystemStore({ ...harness.options, secretStore: counted });
    try {
      expect(refs).toEqual([]);
      expect((await store.secrets.list())[0]).toMatchObject({ name: CRM, hasValue: false, lastRead: { code: 'invalid_input' } });
      await expect(store.secrets.use(CRM)).rejects.toMatchObject({ code: 'source_unavailable', details: { reason: 'invalid_input' } });
    } finally {
      await store.close();
    }
  });
});
