import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DatabaseAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';

import {
  adapterMigrateConnection,
  adapterMigrationStatus,
  appMigrationsOf,
  migrateAdapterDatabase,
  migrateUrlVariable,
} from '../src/app-migrations.js';
import { loadConfig } from '../src/index.js';
import { newPglite, pgliteConnection } from '../src/testing/pglite.js';

// Issue #800: the application migrations for the database of a PostgreSQL adapter.

@DatabaseAdapter({ kind: 'postgres' })
class FakePostgres {
  constructor(readonly config: unknown) {}
  operations() {
    return {};
  }
  async open() {}
  async close() {}
  async execute() {
    return null;
  }
}

@DatabaseAdapter({ kind: 'other' })
class OtherDatabase extends FakePostgres {}

const notes = { id: '202701010000_crm_notes', sql: ['create table notes (id serial primary key, body text not null)'] };
const tags = { id: '202701020000_crm_tags', sql: ['create table tags (id serial primary key)'] };

const postgres = (config: object): ConfiguredAdapter => ({ adapter: FakePostgres, config });

describe('appMigrationsOf', () => {
  it('reads the migrations of each PostgreSQL adapter, and ignores each other adapter', () => {
    const result = appMigrationsOf([tags], {
      'crm-db': postgres({ user: 'crm_app', migrations: [notes] }),
      plain: postgres({ user: 'x' }),
      other: { adapter: OtherDatabase, config: { user: 'x', migrations: [notes] } },
    });
    expect(result).toEqual({ store: [tags], adapters: [{ adapter: 'crm-db', user: 'crm_app', migrations: [notes] }] });
  });

  it('refuses a repeated ID over two targets, a bad ID, no user and two adapters with one variable', () => {
    const run = () =>
      appMigrationsOf([notes], {
        'crm-db': postgres({ user: 'a', migrations: [notes] }),
        crm_db: postgres({ user: 'b', migrations: [tags] }),
        bad: postgres({ user: 'c', migrations: [{ id: 'notes', sql: ['select 1'] }] }),
        nouser: postgres({ migrations: [tags] }),
      });
    expect(run).toThrow(/both have the migration "202701010000_crm_notes"/);
    expect(run).toThrow(/The adapter "bad": The migration ID "notes"/);
    expect(run).toThrow(/The adapter "nouser" has migrations, but no "user"/);
    expect(run).toThrow(/the same variable ZELKOVA_MIGRATE_URL__CRM_DB/);
  });
});

describe('adapterMigrateConnection', () => {
  it('names the variable when it is missing, and never prints the value', async () => {
    const config = await loadConfig({ cwd: '/nonexistent', env: { ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080' } });
    expect(migrateUrlVariable('crm-db')).toBe('ZELKOVA_MIGRATE_URL__CRM_DB');
    expect(() => adapterMigrateConnection('crm-db', {}, config)).toThrow(/Set ZELKOVA_MIGRATE_URL__CRM_DB/);
    const secret = 'mysql://owner:hunter2@db/crm';
    let message = '';
    try {
      adapterMigrateConnection('crm-db', { ZELKOVA_MIGRATE_URL__CRM_DB: secret }, config);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('is not a PostgreSQL URL');
    expect(message).not.toContain('hunter2');
    expect(adapterMigrateConnection('crm-db', { ZELKOVA_MIGRATE_URL__CRM_DB: 'postgres://owner:pw@db/crm' }, config)).toBeDefined();
  });
});

describe('migrateAdapterDatabase', () => {
  let pg: PGlite;
  const target = { adapter: 'crm-db', user: 'postgres', migrations: [notes, tags] };

  beforeEach(async () => {
    pg = await newPglite();
  });

  afterEach(async () => {
    await pg.close();
  });

  const ids = async (): Promise<string[]> =>
    (await pg.query<{ id: string; module: string }>('select id, module from schema_migrations order by id')).rows.map((r) => `${r.id} ${r.module}`);

  it('applies the application migrations without the store tables, records them, and applies nothing the second time', async () => {
    const connection = pgliteConnection(pg);
    expect((await adapterMigrationStatus(target, connection)).pending).toEqual([notes.id, tags.id]);
    expect((await migrateAdapterDatabase({ target, connection })).applied).toEqual([notes.id, tags.id]);
    expect(await ids()).toEqual([`${notes.id} app`, `${tags.id} app`]);
    // The database of the adapter gets no table of the system store.
    expect((await pg.query<{ t: string | null }>(`select to_regclass('data_keys') as t`)).rows[0]?.t).toBeNull();
    expect((await migrateAdapterDatabase({ target, connection })).applied).toEqual([]);
    expect(await adapterMigrationStatus(target, connection)).toMatchObject({ pending: [] });
  });

  it('refuses a changed migration that the database has already', async () => {
    const connection = pgliteConnection(pg);
    await migrateAdapterDatabase({ target: { ...target, migrations: [notes] }, connection });
    const changed = { ...notes, sql: ['create table notes (id bigserial primary key)'] };
    await expect(migrateAdapterDatabase({ target: { ...target, migrations: [changed, tags] }, connection })).rejects.toThrow(
      /source of applied migration\(s\) changed: 202701010000_crm_notes/,
    );
    expect(await ids()).toEqual([`${notes.id} app`]);
  });

  it('with a baseline, records the migrations up to the ID as applied and runs none of them', async () => {
    const connection = pgliteConnection(pg);
    expect((await migrateAdapterDatabase({ target, connection, baseline: notes.id })).applied).toEqual([notes.id]);
    expect(await ids()).toEqual([`${notes.id} app`]);
    expect((await pg.query<{ t: string | null }>(`select to_regclass('notes') as t`)).rows[0]?.t).toBeNull();
    // The next run applies only the migration after the baseline.
    expect((await migrateAdapterDatabase({ target, connection })).applied).toEqual([tags.id]);
  });
});
