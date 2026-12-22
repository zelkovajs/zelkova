import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { moduleContributions } from '../../src/bootstrap.js';
import { MIGRATE_ACTOR } from '../../src/contracts/index.js';
import type { AccountId } from '../../src/contracts/index.js';

import { exportStoredSecrets, migrate, openSystemStore, purgeStoredSecrets, storeContribution } from '../../src/store/index.js';
import type { StoreContribution } from '../../src/store/index.js';
import { fakeLogger, fakeLoggerContribution, newHarness, readFakeLogs } from './support/harness.js';
import type { Harness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;
const AUTH = 'identity.auth-secret';
const IDEMPOTENCY = 'runtime.idempotency-key';
const CRM_VALUE = 'postgres://crm:MARKER-crm-password@crm/db';

/** The contributions of the current code, with the fake logger for the admin entries. */
const current = (): StoreContribution[] => [fakeLoggerContribution, ...moduleContributions({ databaseUrl: null })];

/**
 * The contributions of v0.8.0: the store without the migration of milestone 7, and no
 * upgrade hook. The hooks of the current code need the tables of milestone 7.
 */
const v080 = (): StoreContribution[] => [
  { ...storeContribution, migrations: storeContribution.migrations.filter((m) => m.id === '202611260000_store_init'), upgrade: undefined },
  ...current().map((contribution) => ({ ...contribution, upgrade: undefined })),
];

/** Writes a row of the table `secrets` as v0.8.0 did: the value encrypted with the data keys. */
async function putV080(harness: Harness, rows: { name: string; kind: string; value: string }[]): Promise<void> {
  const store = await openSystemStore({ ...harness.options, contributions: v080(), secretStore: undefined });
  try {
    for (const row of rows) {
      const valueEnc = await store.crypto.encrypt(row.value, { table: 'secrets', column: 'value_enc', rowId: row.name });
      await sql`insert into secrets (name, kind, value_enc, updated_by) values (${row.name}, ${row.kind}, ${valueEnc}, ${MIGRATE_ACTOR})`.execute(
        store.db,
      );
    }
  } finally {
    await store.close();
  }
}

describe('the upgrade from v0.8.0', () => {
  let harness: Harness;
  let dir: string;

  beforeEach(async () => {
    harness = await newHarness();
    dir = await mkdtemp(join(tmpdir(), 'zelkova-upgrade-'));
    await migrate({ ...harness.options, contributions: v080() });
    await putV080(harness, [
      { name: AUTH, kind: 'internal', value: 'auth-key-of-v080' },
      { name: IDEMPOTENCY, kind: 'internal', value: 'idempotency-key-of-v080' },
      { name: 'connection.crm-db', kind: 'connection', value: CRM_VALUE },
    ]);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await harness.pg.close();
  });

  const secretRows = async (): Promise<{ name: string; kind: string }[]> => {
    const store = await openSystemStore({ ...harness.options, contributions: current(), secretStore: undefined });
    try {
      return (await sql<{ name: string; kind: string }>`select name, kind from secrets order by name`.execute(store.db)).rows;
    } finally {
      await store.close();
    }
  };

  it('zelkova migrate copies each internal key with its value, and keeps the user credential in secrets', async () => {
    await migrate({ ...harness.options, contributions: current() });

    const store = await openSystemStore({ ...harness.options, contributions: current() });
    try {
      // Identity and the runtime read these keys, so each session and each idempotency hash stays valid.
      expect(await store.internalKeys.use(AUTH)).toBe('auth-key-of-v080');
      expect(await store.internalKeys.use(IDEMPOTENCY)).toBe('idempotency-key-of-v080');
    } finally {
      await store.close();
    }
    expect(await secretRows()).toEqual([
      { name: 'connection.crm-db', kind: 'connection' },
      { name: AUTH, kind: 'internal' },
      { name: IDEMPOTENCY, kind: 'internal' },
    ]);

    // A second migrate keeps each key.
    await migrate({ ...harness.options, contributions: current() });
    const again = await openSystemStore({ ...harness.options, contributions: current() });
    try {
      expect(await again.internalKeys.use(AUTH)).toBe('auth-key-of-v080');
    } finally {
      await again.close();
    }
  });

  it('zelkova secrets export writes each value to a new file with mode 0600, and no value elsewhere', async () => {
    const file = join(dir, 'secrets.jsonl');
    const exported = await exportStoredSecrets({ ...harness.options, contributions: v080(), logger: fakeLogger, file });

    expect(exported).toEqual({ names: ['connection.crm-db'], skipped: [] });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const lines = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([{ name: 'connection.crm-db', value: CRM_VALUE }]);
    expect(harness.lines.join('\n')).not.toContain('MARKER-crm-password');

    const store = await openSystemStore({ ...harness.options, contributions: v080(), secretStore: undefined });
    try {
      const entries = await readFakeLogs(store);
      expect(entries).toEqual([
        { kind: 'admin', accountId: MIGRATE_ACTOR, outcome: 'ok', meta: { action: 'secrets.export', secrets: 'connection.crm-db', count: 1 } },
      ]);
    } finally {
      await store.close();
    }

    // The command refuses a path that exists, and keeps the file.
    await writeFile(join(dir, 'taken'), 'keep');
    await expect(exportStoredSecrets({ ...harness.options, contributions: v080(), logger: fakeLogger, file: join(dir, 'taken') })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(await readFile(join(dir, 'taken'), 'utf8')).toBe('keep');
  });

  it('zelkova secrets purge deletes the user credentials, keeps the internal rows, and writes one entry with the names', async () => {
    await expect(purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger })).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'pending_migrations' },
    });
    await migrate({ ...harness.options, contributions: current() });

    // #712: the hook of zelkova migrate gives the value the reference of the database store, so the value is in use.
    await expect(purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger })).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'database_store', secrets: ['connection.crm-db'] },
    });
    // A credential with no reference possibly has no copy in the secret store yet.
    await harness.pg.query(`delete from secret_refs`);
    await expect(purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger })).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'no_reference', secrets: ['connection.crm-db'] },
    });
    expect(await secretRows()).toHaveLength(3);

    expect(await purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger, force: true })).toEqual(['connection.crm-db']);

    expect(await secretRows()).toEqual([
      { name: AUTH, kind: 'internal' },
      { name: IDEMPOTENCY, kind: 'internal' },
    ]);
    const reader = await openSystemStore({ ...harness.options, contributions: current(), secretStore: undefined });
    try {
      const purges = (await readFakeLogs(reader)).filter((entry) => entry.meta?.['action'] === 'secrets.purge');
      expect(purges).toEqual([
        { kind: 'admin', accountId: MIGRATE_ACTOR, outcome: 'ok', meta: { action: 'secrets.purge', secrets: 'connection.crm-db', count: 1 } },
      ]);
      expect(JSON.stringify(await readFakeLogs(reader))).not.toContain('MARKER-crm-password');
    } finally {
      await reader.close();
    }
  });

  it('deletes a credential with a reference of a different store without force', async () => {
    await migrate({ ...harness.options, contributions: current() });
    const store = await openSystemStore({ ...harness.options, contributions: current() });
    store.attachLogger(fakeLogger);
    try {
      await store.secrets.put('connection.crm-db', { ref: 'vault/crm' }, admin);
    } finally {
      await store.close();
    }
    expect(await purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger })).toEqual(['connection.crm-db']);
  });

  it('deletes a credential with no reference only with force', async () => {
    await migrate({ ...harness.options, contributions: current() });
    await harness.pg.query(`delete from secret_refs`);
    expect(await purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger, force: true })).toEqual(['connection.crm-db']);
    expect(await secretRows()).toHaveLength(2);
  });
});

const NO_SECRET_KIND = '202612210000_store_no-secret-kind';
const DROP_REF_KIND = '202612220000_store_drop-secret-refs-kind';

/**
 * The contributions of the current code without the given store migrations, and with no
 * upgrade hook. The hooks of the current code write rows that an older schema refuses.
 */
const before = (...ids: string[]): StoreContribution[] => [
  { ...storeContribution, migrations: storeContribution.migrations.filter((m) => !ids.includes(m.id)), upgrade: undefined },
  ...current().map((contribution) => ({ ...contribution, upgrade: undefined })),
];

/** The contributions of v0.12: the store without the migrations of #883 and #886. */
const v012 = (): StoreContribution[] => before(NO_SECRET_KIND, DROP_REF_KIND);

/** The contributions of v0.13: the store without the migration of #886. */
const v013 = (): StoreContribution[] => before(DROP_REF_KIND);

describe('#883: the upgrade from v0.12, with a row of each kind', () => {
  let harness: Harness;
  const USER = ['adapter.pem', 'connection.crm-db', 'model.openai'];

  beforeEach(async () => {
    harness = await newHarness();
    await migrate({ ...harness.options, contributions: v012() });
    const writer = await openSystemStore({ ...harness.options, contributions: v012(), secretStore: undefined });
    try {
      // v0.12 wrote each user row of both tables with its kind.
      const rows = [[AUTH, 'internal'], ['adapter.pem', 'adapter'], ['connection.crm-db', 'connection'], ['model.openai', 'model']] as const;
      for (const [name, kind] of rows) {
        const valueEnc = await writer.crypto.encrypt(`value-of-${name}`, { table: 'secrets', column: 'value_enc', rowId: name });
        await sql`insert into secrets (name, kind, value_enc, updated_by) values (${name}, ${kind}, ${valueEnc}, ${MIGRATE_ACTOR})`.execute(writer.db);
        if (kind !== 'internal') {
          await sql`insert into secret_refs (name, kind, ref, updated_by) values (${name}, ${kind}, ${name}, ${MIGRATE_ACTOR})`.execute(writer.db);
        }
      }
    } finally {
      await writer.close();
    }
    await migrate({ ...harness.options, contributions: current() });
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  const secretRows = async (): Promise<{ name: string; kind: string | null }[]> =>
    (await harness.pg.query<{ name: string; kind: string | null }>('select name, kind from secrets order by name')).rows;

  it('reads each old user row, writes a new user row with no kind, and keeps each internal row', async () => {
    const store = await openSystemStore({ ...harness.options, contributions: current(), secretStore: 'database' });
    store.attachLogger(fakeLogger);
    try {
      for (const name of USER) expect(await store.secrets.use(name)).toBe(`value-of-${name}`);
      expect((await store.secrets.list()).map((secret) => secret.name)).toEqual(USER);
      for (const secret of await store.secrets.list()) expect(secret).not.toHaveProperty('kind');

      // A put and a delete never change an internal row.
      await expect(store.secrets.put(AUTH, { value: 'new' }, admin)).rejects.toMatchObject({ code: 'conflict' });
      await expect(store.secrets.delete(AUTH, admin)).rejects.toMatchObject({ code: 'not_found' });
      await expect(store.secrets.use(AUTH)).rejects.toMatchObject({ code: 'not_found' });

      await store.secrets.put('model.anthropic', { value: 'new-value' }, admin);
      await store.secrets.put('model.openai', { value: 'replaced' }, admin);
      expect(await store.secrets.use('model.openai')).toBe('replaced');
      await store.secrets.delete('adapter.pem', admin);
      expect(await readFakeLogs(store)).toEqual([
        { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.put', secret: 'model.anthropic', ref: 'model.anthropic' } },
        { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.put', secret: 'model.openai', ref: 'model.openai' } },
        { kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.delete', secret: 'adapter.pem', ref: 'adapter.pem' } },
      ]);
    } finally {
      await store.close();
    }
    expect(await secretRows()).toEqual([
      { name: 'connection.crm-db', kind: 'connection' },
      { name: AUTH, kind: 'internal' },
      { name: 'model.anthropic', kind: null },
      { name: 'model.openai', kind: 'model' },
    ]);

    // Export and purge take each user row, also the row with no kind, and keep the internal row.
    const dir = await mkdtemp(join(tmpdir(), 'zelkova-upgrade-'));
    try {
      const file = join(dir, 'secrets.jsonl');
      const exported = await exportStoredSecrets({ ...harness.options, contributions: current(), logger: fakeLogger, file });
      expect(exported.names).toEqual(['connection.crm-db', 'model.anthropic', 'model.openai']);
      expect((await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as unknown)).toContainEqual({
        name: 'model.anthropic',
        value: 'new-value',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(await purgeStoredSecrets({ connection: harness.options.connection, logger: fakeLogger, force: true })).toEqual([
      'connection.crm-db',
      'model.anthropic',
      'model.openai',
    ]);
    expect(await secretRows()).toEqual([{ name: AUTH, kind: 'internal' }]);
  });
});

describe('#886: the upgrade from v0.13, with secret references with a kind and with no kind', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await newHarness();
    await migrate({ ...harness.options, contributions: v013() });
    const writer = await openSystemStore({ ...harness.options, contributions: v013(), secretStore: undefined });
    try {
      // v0.12 wrote each reference with its kind, and v0.13 writes it with no kind.
      const rows = [['connection.crm-db', 'connection'], ['model.anthropic', null]] as const;
      for (const [name, kind] of rows) {
        const valueEnc = await writer.crypto.encrypt(`value-of-${name}`, { table: 'secrets', column: 'value_enc', rowId: name });
        await sql`insert into secrets (name, kind, value_enc, updated_by) values (${name}, ${kind}, ${valueEnc}, ${MIGRATE_ACTOR})`.execute(writer.db);
        await sql`insert into secret_refs (name, kind, ref, updated_by) values (${name}, ${kind}, ${name}, ${MIGRATE_ACTOR})`.execute(writer.db);
      }
    } finally {
      await writer.close();
    }
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  it('zelkova migrate drops secret_refs.kind, keeps each row, and the secret store reads each reference', async () => {
    expect((await migrate({ ...harness.options, contributions: current() })).applied).toContain(DROP_REF_KIND);

    const columns = await harness.pg.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'secret_refs' order by column_name`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual(['created_at', 'name', 'ref', 'updated_at', 'updated_by']);
    expect((await harness.pg.query<{ name: string; ref: string }>('select name, ref from secret_refs order by name')).rows).toEqual([
      { name: 'connection.crm-db', ref: 'connection.crm-db' },
      { name: 'model.anthropic', ref: 'model.anthropic' },
    ]);

    const store = await openSystemStore({ ...harness.options, contributions: current(), secretStore: 'database' });
    try {
      expect((await store.secrets.list()).map((secret) => secret.name)).toEqual(['connection.crm-db', 'model.anthropic']);
      expect(await store.secrets.use('connection.crm-db')).toBe('value-of-connection.crm-db');
      expect(await store.secrets.use('model.anthropic')).toBe('value-of-model.anthropic');
    } finally {
      await store.close();
    }
  });
});
