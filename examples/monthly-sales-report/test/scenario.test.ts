import { readFile } from 'node:fs/promises';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import type { PostgresConfig } from '@zelkovajs/adapter-postgres';
import { DatabaseAdapter } from '@zelkovajs/core';
import { createTestingModule, scriptedLlm } from '@zelkovajs/core/testing';
import type { TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { crmQueries } from '../src/queries/crm.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';
import { pgliteDriver } from './support/pglite-driver.js';

// The scenario of milestone 1 in WHITEPAPER.md, section Milestones: the real crm
// context and the real PostgreSQL adapter read the sales table, the run loads the
// month's sales in a step, and a model drafts the summary. Only the model and the
// database server are replaced: the model by a script, the server by PGlite.

const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000.';

let crmDb: PGlite;
let t: TestingModule | undefined;

beforeEach(async () => {
  crmDb = await PGlite.create();
  await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));
});

afterEach(async () => {
  await t?.close();
  t = undefined;
  await crmDb.close();
});

/** The PostgreSQL adapter of the application module, on the embedded database. */
function crmAdapter(db: PGlite) {
  const driver = pgliteDriver(db);
  @DatabaseAdapter({ kind: 'postgres' })
  class EmbeddedPostgresAdapter extends PostgresAdapter {
    constructor(config: PostgresConfig) {
      super(config, { driver });
    }
  }
  return EmbeddedPostgresAdapter.configure({ host: 'embedded', database: 'crm', user: 'crm_reader', operations: crmQueries });
}

describe('milestone 1 scenario: the first run', () => {
  it('done item 1: runs monthly-sales-report from queued to succeeded, with the draft as its result', async () => {
    t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools,
      roles,
      contexts: { crm: CrmContext },
      adapters: { 'crm-db': crmAdapter(crmDb) },
      llm: scriptedLlm([{ text: DRAFT }]),
      caller: { permissions: roles['sales-analyst'], name: 'owner' },
    });

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ month: '2026-11', region: 'kr', draft: DRAFT });

    const states = await t.logs({ kind: ['run.state'], run });
    expect(states.map((entry) => entry.meta?.['to'])).toEqual(['queued', 'running', 'succeeded']);

    // The step read the rows of November in Korea from the sales table, and only those.
    const [call] = t.modelCalls(run);
    const sent = JSON.stringify(call?.request);
    expect(sent).toContain('\\"customer\\":\\"Acme\\",\\"total\\":120000');
    expect(sent).toContain('Hanbit');
    expect(sent).toContain('Sejong');
    expect(sent).not.toContain('Globex');
    expect(t.stepCalls(run)).toEqual([{ step: 'load-sales', calls: 1 }]);
  });
});
