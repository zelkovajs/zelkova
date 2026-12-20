import { ZelkovaModule } from '@zelkovajs/core';
import { DatabaseAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterOperation, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

// The application module of the `zelkova migrate` tests of issue #800. It has migrations
// for the system store and for the database of one PostgreSQL adapter.

@DatabaseAdapter({ kind: 'postgres' })
class FakePostgres implements DataAdapter {
  operations(): Record<string, AdapterOperation> {
    return {};
  }
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async execute(): Promise<unknown> {
    return null;
  }
}

@ZelkovaModule({
  // The guide "Migrate an application database" shows this region.
  // #region store-migrations
  migrations: [{ id: '202701010000_app_audit', sql: ['create table app_audit (id serial primary key)'] }],
  // #endregion store-migrations
  adapters: {
    'crm-db': configureAdapter<object>(FakePostgres, {
      user: 'postgres',
      migrations: [
        { id: '202701010100_crm_notes', sql: ['create table notes (id serial primary key)'] },
        { id: '202701010200_crm_tags', sql: ['create table tags (id serial primary key)'] },
      ],
    }),
  },
})
export class MigrationsModule {}
