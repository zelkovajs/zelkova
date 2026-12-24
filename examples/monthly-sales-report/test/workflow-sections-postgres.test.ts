import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DBOS } from '@dbos-inc/dbos-sdk';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileSystemAdapter, Zelkova, ZelkovaModule, loadConfig, migrateApplication, moduleContributions, storeAccess } from '@zelkovajs/core';
import type { StartedApplication } from '@zelkovajs/core';
import { createIdGenerator, systemClock } from '@zelkovajs/core/contracts';
import type { ScriptedTurn } from '@zelkovajs/core/testing';
import type { AccountId, Caller, LogEntry, RunId, RunView } from '@zelkovajs/core/contracts';

import { SERVER_URL } from '../../../packages/core/test/support/postgres.js';
import { LOCAL_HOSTS } from '../../../packages/core/src/server/settings.js';
import { appModuleOptions } from '../src/app.module.js';
import { crmAdapter } from './support/crm-adapter.js';
import { ScriptedModel } from './support/scripted-model.js';
import { MonthlySalesReportSections } from './support/sections/monthly-sales-report.sections.js';
import { runDiagram, sectionRuns } from './support/sections/sections.js';

// The prototype of the named sections (#924) on the real DBOS and a real PostgreSQL
// server. The test runs only when ZELKOVA_TEST_POSTGRES_URL names a server on this
// computer. It creates its own database, and it drops that database at the end.
//
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     pnpm vitest run examples/monthly-sales-report/test/workflow-sections-postgres.test.ts

const CONFIG = { server: { publicUrl: 'http://localhost:8080', port: 0 }, runtime: { shutdownGrace: '1s' } };
const database = `zelkova_test_${randomBytes(6).toString('hex')}`;
const ids = createIdGenerator(systemClock);
const callerOf = (accountId: AccountId): Caller => ({ accountId, accountKind: 'person', via: { kind: 'session' } });
const alice = callerOf(ids('acc'));
const bob = callerOf(ids('acc'));

let admin: pg.Client;
let crmDb: PGlite;
let dir: string;
let env: Record<string, string>;
let app: StartedApplication | undefined;

/**
 * Stops the application, if it runs, and starts it on DBOS. DBOS keeps its registry for
 * the life of a process, so the function clears it, as a new process does.
 * @param turns the answers that the model still gives.
 */
async function restart(turns: ScriptedTurn[]) {
  await app?.stop();
  await DBOS.shutdown({ deregister: true });
  const options = appModuleOptions(FileSystemAdapter.configure({ mount: dir }));
  const model = ScriptedModel.configure({ turns, onRequest: () => {} });
  @ZelkovaModule({ ...options, workflows: [MonthlySalesReportSections], adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) }, models: { default: model, private: model } })
  class SectionsModule {}
  app = await Zelkova.create(SectionsModule, { cwd: dir, env, config: CONFIG, consoleRoot: null, host: '127.0.0.1', handleSignals: false, allowNewModels: true, out: () => {} });
  await app.start();
  return app.modules()!;
}

type Modules = Awaited<ReturnType<typeof restart>>;

/** Reads the run until it opens the wait or ends. */
async function until({ access, runtime }: Modules, id: RunId, done: (run: RunView) => boolean): Promise<RunView> {
  for (const end = Date.now() + 20_000; ; ) {
    const run = await access.scope(() => runtime.runs.get(alice, id));
    if (done(run) || Date.now() > end) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const answer = ({ access, runtime }: Modules, by: Caller, run: RunView) =>
  access.scope(() => runtime.runs.answer(by, run.id, { waitId: run.wait!.id, value: { approve: true } }));

/** The log of the run, the oldest entry first. */
async function logOf({ access, logger }: Modules, runId: RunId): Promise<LogEntry[]> {
  await logger.flush();
  const { items } = await access.scope(() => logger.query(alice, { runId, limit: 200 }));
  return items.toReversed();
}

describe.skipIf(SERVER_URL === undefined)('named sections on DBOS', () => {
  beforeAll(async () => {
    const url = new URL(SERVER_URL!);
    if (!LOCAL_HOSTS.has(url.hostname)) throw new Error(`ZELKOVA_TEST_POSTGRES_URL must name a server on this computer, not ${url.hostname}.`);
    admin = new pg.Client({ connectionString: SERVER_URL });
    await admin.connect();
    await admin.query(`create database ${database}`);
    url.pathname = `/${database}`;
    env = { ZELKOVA_DATABASE_URL: url.toString(), ZELKOVA_MASTER_KEY: randomBytes(32).toString('base64') };
    dir = await mkdtemp(join(tmpdir(), 'zelkova-sections-'));
    crmDb = await PGlite.create();
    await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));

    const config = await loadConfig({ cwd: dir, env, values: CONFIG });
    await migrateApplication({ config, access: await storeAccess(config, env), contributions: moduleContributions({ databaseUrl: env['ZELKOVA_DATABASE_URL']! }), env, out: () => {} });
    const db = new pg.Client({ connectionString: url.toString() });
    await db.connect();
    for (const [name, { accountId }, role] of [['alice', alice, 'sales-analyst'], ['bob', bob, 'report-approver']] as const) {
      await db.query(`insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', 'member')`, [accountId, name, `${name}@example.com`]);
      await db.query('insert into role_assignments (account_id, role, assigned_by) values ($1, $2, $1)', [accountId, role]);
    }
    await db.end();
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    await crmDb?.close();
    await admin?.query(`drop database if exists ${database} with (force)`);
    await admin?.end();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('gives the path of a run that restarts in two sections, and repeats no step', async () => {
    let modules = await restart([
      { toolCalls: [{ name: 'send_invoice_reminder', input: { customerId: 1, invoice: 'INV-2026-0912', message: 'Please pay.' } }] },
    ]);
    const { run } = await modules.access.scope(() =>
      modules.runtime.router.submit({ requestId: ids('req'), receivedAt: new Date().toISOString(), trigger: 'api', caller: alice, workflow: 'monthly-sales-report-sections', input: { month: '2026-11', region: 'kr' } }),
    );

    let view = await until(modules, run.id, (now) => now.wait !== undefined);
    expect(view.wait?.name).toBe('draft-report/tool-1-1/approval');
    modules = await restart([{ text: '# Sales summary' }]);
    await answer(modules, alice, view);

    view = await until(modules, run.id, (now) => now.wait?.name === 'approve');
    expect(sectionRuns(await logOf(modules, run.id), view.status).map(({ name, status }) => `${name}: ${status}`)).toEqual([
      'Load sales: completed', 'Draft report: completed', 'Approve: waiting',
    ]);
    modules = await restart([]);
    await answer(modules, bob, view);

    view = await until(modules, run.id, (now) => now.finishedAt !== null);
    expect(view).toMatchObject({ status: 'succeeded', result: { status: 'published', path: 'monthly/kr/2026-11.md' } });
    const entries = await logOf(modules, run.id);
    expect(sectionRuns(entries, view.status)).toEqual([
      { name: 'Load sales', status: 'completed', waits: [] },
      { name: 'Draft report', status: 'completed', waits: ['approval of send_invoice_reminder'] },
      { name: 'Approve', status: 'completed', waits: ['approve'] },
      { name: 'Save report', status: 'completed', waits: [] },
    ]);
    expect(runDiagram(entries, view.status)).toContain('    s4 --> end_');
    const steps = entries.filter(({ kind }) => kind === 'step').map(({ name }) => name);
    expect(new Set(steps).size).toBe(steps.length);
  }, 90_000);
});
