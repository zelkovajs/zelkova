import { Kysely, sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError, systemClock } from '../../src/contracts/index.js';

import { MIGRATE_LOCK, findPendingMigrations, migrate, migrationChecksum, openSystemStore, tryHoldAdvisoryLock } from '../../src/store/index.js';
import type { CodeMigration, Database, Migration, StoreContribution, SystemStore } from '../../src/store/index.js';
import { newHarness } from './support/harness.js';
import type { Harness } from './support/harness.js';

function table(id: string, name: string): Migration {
  return { id, sql: [`create table ${name} (id text primary key)`] };
}

async function tableExists(harness: Harness, name: string): Promise<boolean> {
  const result = await harness.pg.query<{ exists: boolean }>('select to_regclass($1) is not null as exists', [name]);
  return result.rows[0]?.exists === true;
}

async function appliedIds(harness: Harness): Promise<string[]> {
  const result = await harness.pg.query<{ id: string }>('select id from schema_migrations order by id', []);
  return result.rows.map((row) => row.id);
}


/** The second migration of the store. Its ID sorts after each demo migration. */
const SECRET_REFS = '202612100000_store_secret-refs';
/** The third migration of the store (#655). */
const LOST_KEYS = '202612110000_store_lost-data-keys';
/** The fourth migration of the store (#883). */
const NO_SECRET_KIND = '202612210000_store_no-secret-kind';
/** The fifth migration of the store (#886). */
const DROP_REF_KIND = '202612220000_store_drop-secret-refs-kind';
describe('migrations', () => {
  let harness: Harness;
  const first = table('202611260200_demo_first', 'demo_first');
  const second = table('202611260300_demo_second', 'demo_second');

  beforeEach(async () => {
    harness = await newHarness([]);
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  it('applies each pending migration in ID order and records it with its checksum', async () => {
    const demo: StoreContribution = { module: 'demo', migrations: [second, first] };
    const result = await migrate({ ...harness.options, contributions: [demo] });

    expect(result.applied).toEqual(['202611260000_store_init', '202611260200_demo_first', '202611260300_demo_second', SECRET_REFS, LOST_KEYS, NO_SECRET_KIND, DROP_REF_KIND]);
    const rows = await harness.pg.query<{ id: string; module: string; checksum: string }>(
      'select id, module, checksum from schema_migrations order by id',
      [],
    );
    expect(rows.rows[1]).toEqual({ id: first.id, module: 'demo', checksum: migrationChecksum(first) });
    expect(migrationChecksum(first)).toMatch(/^[0-9a-f]{64}$/);

    const again = await migrate({ ...harness.options, contributions: [demo] });
    expect(again.applied).toEqual([]);
  });

  it('an instance exits and names the migration that the database lacks', async () => {
    await migrate({ ...harness.options, contributions: [{ module: 'demo', migrations: [first] }] });

    const newer = { ...harness.options, contributions: [{ module: 'demo', migrations: [first, second] }] };
    const failure = await openSystemStore(newer).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ZelkovaError);
    expect((failure as ZelkovaError).message).toContain('202611260300_demo_second');
    expect((failure as ZelkovaError).message).toContain('zelkova migrate');
    expect((failure as ZelkovaError).details).toMatchObject({ missing: ['202611260300_demo_second'] });
  });

  it('an instance on an empty database names each missing migration', async () => {
    const failure = await openSystemStore(harness.options).catch((error: unknown) => error);
    expect((failure as ZelkovaError).details).toMatchObject({ missing: ['202611260000_store_init', SECRET_REFS, LOST_KEYS, NO_SECRET_KIND, DROP_REF_KIND] });
  });

  it('an older instance starts on a database with a migration from a newer version', async () => {
    await migrate({ ...harness.options, contributions: [{ module: 'demo', migrations: [first, second] }] });

    const older = await openSystemStore({ ...harness.options, contributions: [{ module: 'demo', migrations: [first] }] });
    try {
      expect((await older.health()).ok).toBe(true);
    } finally {
      await older.close();
    }
  });

  it('an edited applied migration stops migrate before it applies anything', async () => {
    await migrate({ ...harness.options, contributions: [{ module: 'demo', migrations: [first] }] });

    const edited: Migration = { id: first.id, sql: ['create table demo_first (id text primary key, extra text)'] };
    const failure = await migrate({
      ...harness.options,
      contributions: [{ module: 'demo', migrations: [edited, second] }],
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ZelkovaError);
    expect((failure as ZelkovaError).details).toMatchObject({ reason: 'checksum_changed', changed: [first.id] });
    expect(await tableExists(harness, 'demo_second')).toBe(false);
    expect(await appliedIds(harness)).toEqual(['202611260000_store_init', first.id, SECRET_REFS, LOST_KEYS, NO_SECRET_KIND, DROP_REF_KIND]);
  });

  it('rolls back a failed migration, keeps the earlier ones, and continues on the next run', async () => {
    let fail = true;
    const broken: Migration = {
      id: '202611260300_demo_broken',
      version: '1',
      async up(tx) {
        await sql`create table demo_broken (id text primary key)`.execute(tx);
        if (fail) throw new Error('boom');
      },
    };
    const contributions = [{ module: 'demo', migrations: [first, broken] }];
    const failure = await migrate({ ...harness.options, contributions }).catch((error: unknown) => error);

    expect((failure as ZelkovaError).details).toMatchObject({ migration: broken.id });
    expect(await tableExists(harness, 'demo_broken')).toBe(false);
    expect(await appliedIds(harness)).toEqual(['202611260000_store_init', first.id]);

    // The source stays the same. Only the condition outside it changes.
    fail = false;
    const result = await migrate({ ...harness.options, contributions });
    expect(result.applied).toEqual([broken.id, SECRET_REFS, LOST_KEYS, NO_SECRET_KIND, DROP_REF_KIND]);
  });

  it('runs the upgrade hooks after all migrations, in the order of the contributions', async () => {
    const calls: string[] = [];
    const hook = (name: string) => async (store: SystemStore) => {
      const pending = await findPendingMigrations(store.db, [{ module: 'demo', migrations: [first, second] }]);
      calls.push(`${name}:${pending.length}`);
    };
    await migrate({
      ...harness.options,
      contributions: [
        { module: 'demo', migrations: [first], upgrade: hook('demo') },
        { module: 'later', migrations: [second], upgrade: hook('later') },
      ],
    });
    expect(calls).toEqual(['demo:0', 'later:0']);
  });

  it('issue 646: waits for the lock between tries, and reports the wait once', async () => {
    // A different session holds the lock, as a second `zelkova migrate` finds it.
    const other = new Kysely<Database>({ dialect: harness.options.connection.createDialect() });
    try {
      const held = await tryHoldAdvisoryLock(other, MIGRATE_LOCK);
      expect(held).not.toBeNull();
      let sleeps = 0;
      let waits = 0;
      const result = await migrate({
        ...harness.options,
        // The third pause ends the wait: the other session releases the lock.
        clock: {
          ...systemClock,
          async sleep(ms) {
            expect(ms).toBe(1_000);
            sleeps += 1;
            if (sleeps === 3) await held!.release();
          },
        },
        onLockWait: () => {
          waits += 1;
        },
      });
      expect(sleeps).toBe(3);
      expect(waits).toBe(1);
      expect(result.applied).toEqual(['202611260000_store_init', SECRET_REFS, LOST_KEYS, NO_SECRET_KIND, DROP_REF_KIND]);
      // The command released the lock, so a different session can take it.
      const next = await tryHoldAdvisoryLock(other, MIGRATE_LOCK);
      expect(next).not.toBeNull();
      await next!.release();
    } finally {
      await other.destroy();
    }
  });

  it('issue 40: the checksum does not depend on the function text', () => {
    const plain: Migration = { id: first.id, sql: ['create table demo_first (id text primary key)'] };
    const joined: Migration = { id: first.id, sql: ['create table demo_first ' + '(id text primary key)'] };
    expect(migrationChecksum(joined)).toBe(migrationChecksum(plain));
    expect(migrationChecksum(first)).toBe(migrationChecksum(plain));

    // Two function texts, as two compilers can emit them, with the same SQL and version.
    const statement = 'create table demo_code (id text primary key)';
    const modern: CodeMigration = {
      id: '202611260400_demo_code',
      version: '1',
      async up(tx) {
        await sql.raw(statement).execute(tx);
      },
    };
    const legacy: CodeMigration = {
      id: '202611260400_demo_code',
      version: '1',
      up: function (tx) {
        return sql.raw(statement).execute(tx).then(function () {
          return undefined;
        });
      },
    };
    expect(modern.up.toString()).not.toBe(legacy.up.toString());
    expect(migrationChecksum(legacy)).toBe(migrationChecksum(modern));
  });

  it('issue 40: a changed SQL statement or version changes the checksum', () => {
    const edited: Migration = { id: first.id, sql: ['create table demo_first (id text primary key, extra text)'] };
    expect(migrationChecksum(edited)).not.toBe(migrationChecksum(first));

    const split: Migration = { id: first.id, sql: ['create table demo_first', '(id text primary key)'] };
    expect(migrationChecksum(split)).not.toBe(migrationChecksum(first));

    const up = async (): Promise<void> => {};
    expect(migrationChecksum({ id: first.id, version: '1', up })).not.toBe(migrationChecksum({ id: first.id, version: '2', up }));
  });

  it('refuses a migration without a source for its checksum', async () => {
    const shapes = [
      { id: '202611260400_demo_bad', up: async () => {} },
      { id: '202611260400_demo_bad', version: ' ', up: async () => {} },
      { id: '202611260400_demo_bad', sql: [] },
      { id: '202611260400_demo_bad', sql: [], version: '1', up: async () => {} },
      { id: '202611260400_demo_bad', sql: ['create table x (id text)'], version: '1' },
      { id: '202611260400_demo_bad', sql: ['create table x (id text)'], version: '1', up: async () => {} },
    ];
    for (const shape of shapes) {
      await expect(
        migrate({ ...harness.options, contributions: [{ module: 'demo', migrations: [shape as unknown as Migration] }] }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('issue 88: refuses an empty migration entry, and names the contribution and the position', async () => {
    for (const entry of [undefined, null]) {
      const migrations = [first, entry as unknown as Migration];
      const failure = migrate({ ...harness.options, contributions: [{ module: 'demo', migrations }] });
      await expect(failure).rejects.toBeInstanceOf(ZelkovaError);
      await expect(failure).rejects.toMatchObject({
        code: 'invalid_input',
        message: 'The contribution "demo" has an empty migration entry at position 1.',
      });
    }
    expect(await tableExists(harness, 'demo_first')).toBe(false);
  });

  it('refuses two migrations with the same ID, and an ID without the format', async () => {
    await expect(
      migrate({ ...harness.options, contributions: [{ module: 'demo', migrations: [first, first] }] }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      migrate({ ...harness.options, contributions: [{ module: 'demo', migrations: [table('first', 'x')] }] }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
