import type { PGlite } from '@electric-sql/pglite';

import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import type { PostgresConfig } from '@zelkovajs/adapter-postgres';
import { DatabaseAdapter } from '@zelkovajs/adapter-kit/contracts';

import { crmQueries } from '../../src/queries/crm.js';
import { pgliteDriver } from './pglite-driver.js';

/** The PostgreSQL adapter of the application module, on the embedded database. */
export function crmAdapter(db: PGlite) {
  const driver = pgliteDriver(db);
  @DatabaseAdapter({ kind: 'postgres' })
  class EmbeddedPostgresAdapter extends PostgresAdapter {
    constructor(config: PostgresConfig) {
      super(config, { driver });
    }
  }
  return EmbeddedPostgresAdapter.configure({ host: 'embedded', database: 'crm', user: 'crm_reader', operations: crmQueries });
}
