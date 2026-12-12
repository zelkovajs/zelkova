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

  it('acceptance 25: zelkova migrate copies each internal key with its value, and keeps the user credential in secrets', async () => {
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

  it('acceptance 26: zelkova secrets export writes each value to a new file with mode 0600, and no value elsewhere', async () => {
    const file = join(dir, 'secrets.jsonl');
    const exported = await exportStoredSecrets({ ...harness.options, contributions: v080(), logger: fakeLogger, file });

    expect(exported).toEqual({ names: ['connection.crm-db'], skipped: [] });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const lines = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([{ name: 'connection.crm-db', kind: 'connection', value: CRM_VALUE }]);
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

  it('acceptance 28: zelkova secrets purge deletes the user credentials, keeps the internal rows, and writes one entry with the names', async () => {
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
      await store.secrets.put('connection.crm-db', 'connection', { ref: 'vault/crm' }, admin);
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
