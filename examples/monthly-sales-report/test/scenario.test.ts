import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileSystemAdapter } from '@zelkovajs/core';
import { createTestingModule, scriptedLlm } from '@zelkovajs/core/testing';
import type { ScriptedTurn, TestCaller, TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { ReportsContext } from '../src/contexts/reports.context.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';
import { ReadReport } from '../src/workflows/read-report.workflow.js';
import { crmAdapter } from './support/crm-adapter.js';

// The scenarios of milestones 1, 2 and 3 in WHITEPAPER.md, section Milestones. The real
// crm context and the real PostgreSQL adapter read and write the crm tables. The real
// reports context and the file system adapter save the report in a temporary directory.
// Only the model and the database server are replaced: the model by a script, the
// server by PGlite. docs/milestones/2-approval.md runs the same scenario by hand.
// test/mcp-scenario.test.ts runs the milestone 3 scenario over MCP.

const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000.';

let crmDb: PGlite;
let mount: string;
let t: TestingModule | undefined;

beforeEach(async () => {
  crmDb = await PGlite.create();
  await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));
  mount = await mkdtemp(join(tmpdir(), 'zelkova-reports-'));
});

afterEach(async () => {
  await t?.close();
  t = undefined;
  await crmDb.close();
  await rm(mount, { recursive: true, force: true });
});

// Alice is a sales analyst, and Bob is a report approver. The owner assigns these roles
// in the console in the manual run.
const ALICE: TestCaller = { name: 'alice', permissions: roles['sales-analyst'] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };
const INPUT = { month: '2026-11', region: 'kr' };
const SAVED = 'monthly/kr/2026-11.md';

/** The testing module of the scenario: the real contexts, the real adapters and a scripted model. */
async function scenario(turns: ScriptedTurn[] = [{ text: DRAFT }]): Promise<TestingModule> {
  const model = scriptedLlm(turns);
  t = await createTestingModule({
    workflows: [MonthlySalesReport, ReadReport],
    tools,
    roles,
    contexts: { crm: CrmContext, reports: ReportsContext },
    adapters: {
      'crm-db': crmAdapter(crmDb),
      'reports-store': FileSystemAdapter.configure({ mount }),
    },
    // The workflow drafts with `private`. The model `default` is the default model of the LLM provider.
    llm: { private: model, default: model },
    caller: ALICE,
  });
  return t;
}

/** The content of a saved report on the file system, or null. */
async function saved(path: string): Promise<string | null> {
  return readFile(join(mount, path), 'utf8').catch(() => null);
}

describe('milestone 1 scenario: the first run', () => {
  it('done item 1: loads the sales of the month in a step, and a model drafts the summary', async () => {
    const t = await scenario();

    const run = await t.start('monthly-sales-report', INPUT);

    expect(run.status).toBe('waiting');
    expect(run.wait?.question).toContain(DRAFT);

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

describe('milestone 2 scenario: the approval', () => {
  it('Alice starts the report, the run drafts it and waits, Bob approves, and the run saves it where Alice finds it', async () => {
    const t = await scenario();

    const run = await t.start('monthly-sales-report', INPUT, { as: ALICE });
    expect(run.status).toBe('waiting');
    expect(run.wait?.question).toContain('Publish the kr report for 2026-11?');
    expect(await saved(SAVED)).toBeNull();

    // The instance restarts while the run waits. The run waits again at the same wait.
    const waitId = run.wait?.id;
    await run.restart();
    expect(run.status).toBe('waiting');
    expect(run.wait?.id).toBe(waitId);

    await run.answer({ approve: true }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'published', path: SAVED });
    expect(await saved(SAVED)).toBe(DRAFT);
    expect(await readdir(join(mount, 'monthly', 'kr'))).toEqual(['2026-11.md']);

    // The restart and the answer repeated no finished step and no model call.
    expect(t.stepCalls(run)).toEqual([
      { step: 'load-sales', calls: 1 },
      { step: 'save-report', calls: 1 },
    ]);
    expect(t.modelCalls(run)).toHaveLength(1);

    const states = await t.logs({ kind: ['run.state'], run });
    expect(states.map((entry) => entry.meta?.['to'])).toEqual(['queued', 'running', 'waiting', 'running', 'succeeded']);

    // Alice finds the report: the storage adapter reads the saved file back.
    const found = await t.start('read-report', INPUT, { as: ALICE });
    expect(found.status).toBe('succeeded');
    expect(found.result).toEqual({ path: SAVED, body: DRAFT });
  });

  it('Alice cannot approve her own run', async () => {
    const t = await scenario();
    const run = await t.start('monthly-sales-report', INPUT, { as: ALICE });

    await expect(run.answer({ approve: true }, { as: ALICE })).rejects.toMatchObject({ code: 'permission_denied' });
    expect(run.status).toBe('waiting');
    expect(await saved(SAVED)).toBeNull();
  });

  it('a starter who also holds reports:approve cannot approve the own run, because the wait excludes the starter', async () => {
    const t = await scenario();
    const both: TestCaller = { name: 'carol', permissions: [...roles['sales-analyst'], ...roles['report-approver']] };
    const run = await t.start('monthly-sales-report', INPUT, { as: both });

    await expect(run.answer({ approve: true }, { as: both })).rejects.toMatchObject({ code: 'permission_denied' });
    expect(run.status).toBe('waiting');
  });

  it('Bob cannot start a run', async () => {
    const t = await scenario();

    await expect(t.start('monthly-sales-report', INPUT, { as: BOB })).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('a report that nobody approves within three days fails with timeout, and the run saves nothing', async () => {
    const t = await scenario();
    const run = await t.start('monthly-sales-report', INPUT, { as: ALICE });

    await t.clock.advance('3d');

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('timeout');
    expect(await saved(SAVED)).toBeNull();
    await expect(run.answer({ approve: true }, { as: BOB })).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('milestone 3 scenario: the model uses the crm tools', () => {
  const REMINDER = { customerId: 1, invoice: 'INV-2026-0912', message: 'Please pay the invoice INV-2026-0912 of 15,000.' };
  const TURNS: ScriptedTurn[] = [
    { toolCalls: [{ name: 'lookup_customer', input: { email: 'billing@acme.example' } }] },
    { toolCalls: [{ name: 'send_invoice_reminder', input: REMINDER }] },
    { text: DRAFT },
  ];

  /** The rows of the invoice_reminders table. */
  async function reminderRows() {
    return (await crmDb.query('select customer_id, invoice, message, requested_by from invoice_reminders order by id')).rows;
  }

  it('the model looks up Acme, Alice approves the reminder, the instance restarts, Bob approves, and the model is not asked again', async () => {
    const t = await scenario(TURNS);

    const run = await t.start('monthly-sales-report', INPUT, { as: ALICE });

    // The sales rows give the model the email of each customer.
    expect(JSON.stringify(t.modelCalls(run)[0]?.request)).toContain('billing@acme.example');
    // The lookup read the overdue invoice from the customers table.
    expect(JSON.stringify(t.modelCalls(run)[1]?.request)).toContain('INV-2026-0912');
    expect(run.wait?.question).toContain('send_invoice_reminder');
    expect(await reminderRows()).toEqual([]);

    await run.approve({ as: ALICE });
    expect(await reminderRows()).toHaveLength(1);
    expect(await reminderRows()).toEqual([expect.objectContaining({ customer_id: 1, invoice: 'INV-2026-0912', message: REMINDER.message })]);

    // The instance restarts while the run waits for Bob. The run waits again at the same wait.
    expect(run.wait?.name).toBe('approve');
    const waitId = run.wait?.id;
    await run.restart();
    expect(run.status).toBe('waiting');
    expect(run.wait?.id).toBe(waitId);

    await run.answer({ approve: true }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'published', path: SAVED });
    expect(await saved(SAVED)).toBe(DRAFT);
    // The restart repeated no model turn and no tool call: one reminder, three turns.
    expect(t.modelCalls(run)).toHaveLength(3);
    expect(await reminderRows()).toHaveLength(1);
    expect(t.toolCalls(run).map((call) => call.tool)).toEqual(['sales_by_month', 'lookup_customer', 'send_invoice_reminder', 'save_report']);
  });
});
