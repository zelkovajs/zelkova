import { readFile } from 'node:fs/promises';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Workflow } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';
import type { LogEntry } from '@zelkovajs/core/contracts';
import { createTestingModule, fakeContext, fakeFileContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { ScriptedTurn, TestCaller, TestRun, TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { SupplierContext } from '../src/contexts/supplier.context.js';
import type { Customer } from '../src/queries/crm.js';
import { roles, supplierRoles } from '../src/roles.js';
import { SaveSupplierReport } from '../src/tools/save-supplier-report.tool.js';
import { tools } from '../src/tools/index.js';
import { MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';
import { MonthlySalesReportSections } from './support/sections/monthly-sales-report.sections.js';
import { runDiagram, sectionRuns, sections } from './support/sections/sections.js';
import { SUPPLIER_CSV } from './support/supplier-portal.js';

// The tests of the prototype of the named sections (#924). They compare the port with the
// current workflow. docs/decisions/0013-workflow-nodes.md states the result.

/** Drafts until the reviewer is content, so a section runs again. */
@Workflow({ name: 'loop', description: 'Sections in a loop', input: z.object({}), version: 1, permissions: [] })
class Loop {
  async run(_: unknown, ctx: WorkflowContext) {
    const section = sections(ctx);
    for (let round = 1; ; round += 1) {
      await section('Draft', () => ctx.step(`write-${round}`, async () => round));
      const { ok } = await section('Review', () => ctx.waitForInput({ question: `Is draft ${round} good?`, schema: z.object({ ok: z.boolean() }) }));
      if (ok) return round;
    }
  }
}

const Mode = z.object({ mode: z.enum(['throw', 'catch', 'nested', 'name']) });

/** A workflow with each way to break a section. */
@Workflow({ name: 'broken', description: 'Sections that fail', input: Mode, version: 1, permissions: [] })
class Broken {
  async run({ mode }: z.output<typeof Mode>, ctx: WorkflowContext) {
    const section = sections(ctx);
    if (mode === 'nested') return section('Outer', () => section('Inner', async () => 1));
    if (mode === 'name') return section('two\nlines', async () => 1);
    const failed = section('Try "A" & <B>', () => ctx.step('fail', () => Promise.reject(new Error('No.')), { retry: { attempts: 1 } }));
    if (mode === 'throw') return failed;
    await failed.catch(() => {});
    await ctx.waitForInput({ question: 'Continue?', schema: z.object({}) });
    return section('Recover', async () => 'recovered');
  }
}

const DRAFT = '# Sales summary\nAcme led November.';
const ALICE: TestCaller = { name: 'alice', permissions: [...roles['sales-analyst'], ...supplierRoles['supplier-reader']] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };
const ACME: Customer = { id: 1, name: 'Acme', email: 'billing@acme.example', region: 'kr', overdueInvoice: 'INV-2026-0912', overdueAmount: 15_000 };
const INPUT = { month: '2026-11', region: 'kr' };
const REMINDER: ScriptedTurn = { toolCalls: [{ name: 'send_invoice_reminder', input: { customerId: 1, invoice: 'INV-2026-0912', message: 'Please pay.' } }] };

let t: TestingModule | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A testing module with the current workflow and the port. The two take the same turns. */
async function testing(turns: ScriptedTurn[] = [{ text: DRAFT }]) {
  const reports = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
  const model = scriptedLlm([...turns, ...turns]);
  t = await createTestingModule({
    workflows: [MonthlySalesReport, MonthlySalesReportSections, Loop, Broken],
    tools: [...tools, SaveSupplierReport],
    contexts: {
      crm: fakeContext(CrmContext, {
        salesByMonth: async () => [{ customer: 'Acme', total: 120_000, email: ACME.email }],
        customerByEmail: async () => ACME,
        sendInvoiceReminder: async (input) => ({ id: 1, customerId: input.customerId, invoice: input.invoice, createdAt: '2026-12-01 09:00:00+00' }),
      }),
      supplier: fakeContext(SupplierContext, {
        monthlyReport: async ({ month }) => ({ body: new TextEncoder().encode(SUPPLIER_CSV[month]!), contentType: 'text/csv', fileName: `supplier-${month}.csv` }),
      }),
      reports,
    },
    llm: { private: model, default: model },
    caller: ALICE,
  });
  return { t, reports };
}

/** Each section run as one line: its name, its status and its waits. */
async function path(t: TestingModule, run: TestRun): Promise<string[]> {
  return sectionRuns(await t.logs({ run }), run.status).map(({ name, status, waits }) => [name, status, ...waits].join(' | '));
}

const diagram = async (t: TestingModule, run: TestRun) => runDiagram(await t.logs({ run }), run.status);

describe('the port of monthly-sales-report', () => {
  const APPROVED = ['Load sales | completed', 'Draft report | completed', 'Approve | completed | approve', 'Save report | completed'];

  it.each([
    { name: 'approved', input: INPUT, approve: true, turns: undefined, sections: APPROVED },
    { name: 'approved, with the supplier report', input: { ...INPUT, supplier: true }, approve: true, turns: undefined, sections: APPROVED.toSpliced(1, 0, 'Supplier report | completed') },
    { name: 'rejected', input: INPUT, approve: false, turns: undefined, sections: APPROVED.slice(0, 3) },
    { name: 'approved, without a month and reminders', input: { region: 'kr', sendReminders: false }, approve: true, turns: undefined, sections: APPROVED },
    { name: 'approved, with a reminder', input: INPUT, approve: true, turns: [REMINDER, { text: DRAFT }], sections: APPROVED.with(1, 'Draft report | completed | approval of send_invoice_reminder') },
  ])('gives the result of the current workflow and its own path: $name', async ({ input, approve, turns, sections }) => {
    const { t, reports } = await testing(turns);
    const observed = [];
    for (const workflow of ['monthly-sales-report-sections', 'monthly-sales-report']) {
      const run = await t.start(workflow, input, { as: ALICE });
      if (turns !== undefined) await run.approve({ as: ALICE });
      const question = run.wait?.question;
      await run.answer({ approve }, { as: BOB });
      const files = await Promise.all((await reports.list('')).map(async (file) => [file, await reports.read(file)]));
      observed.push({
        status: run.status,
        result: run.result,
        question,
        files,
        toolCalls: t.toolCalls(run),
        // The scripted model numbers its tool calls over both runs.
        modelCalls: JSON.parse(JSON.stringify(t.modelCalls(run)).replace(/call_\d+_/g, 'call_')) as unknown,
        // The sections change no name of a step.
        steps: t.stepCalls(run).filter(({ step }) => !step.startsWith('section-')),
      });
      expect(await path(t, run)).toEqual(workflow === 'monthly-sales-report-sections' ? sections : []);
    }
    expect(observed[0]).toEqual(observed[1]);
    expect(observed[0]).toMatchObject({ status: 'succeeded', result: { status: approve ? 'published' : 'rejected' } });
  });

  it('gives the diagram of the decision record, also after a restart, and repeats no step', async () => {
    const { t } = await testing([REMINDER, REMINDER, { text: DRAFT }]);
    const run = await t.start('monthly-sales-report-sections', { ...INPUT, supplier: true }, { as: ALICE });
    expect((await path(t, run)).at(-1)).toBe('Draft report | waiting | approval of a tool call');
    await run.restart();
    await run.approve({ as: ALICE });
    await run.approve({ as: ALICE });
    await run.restart();
    await run.answer({ approve: true }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(t.stepCalls(run).filter(({ calls }) => calls !== 1)).toEqual([]);
    expect(t.modelCalls(run)).toHaveLength(3);
    const record = await readFile(new URL('../../../docs/decisions/0013-workflow-nodes.md', import.meta.url), 'utf8');
expect(record).toContain(await diagram(t, run));
  });

  it('does not give the approval of a later call to a declined call', async () => {
    const { t } = await testing([REMINDER, REMINDER, { text: DRAFT }]);
    const run = await t.start('monthly-sales-report-sections', INPUT, { as: ALICE });
    await run.decline('Not now.', { as: ALICE });
    await run.approve({ as: ALICE });
    expect((await path(t, run))[1]).toBe('Draft report | completed | approval of a tool call | approval of send_invoice_reminder');
  });
});

describe('the waits of a section', () => {
  const entry = (kind: string, name: string, meta = {}) => ({ kind, name, outcome: 'ok', meta }) as unknown as LogEntry;
  const start = entry('step', 'section-1/Draft/start');
  const opened = (name: string) => entry('wait', name, { event: 'opened' });
  const call = entry('tool.call', 'send', { approver: 'acc_1' });

  it('keeps a declined approval without a tool when the next approved call retries', () => {
    const [run] = sectionRuns([start, opened('draft/tool-1-1/approval'), opened('draft/tool-2-1/approval'), call, call], 'running');
    expect(run?.waits).toEqual(['approval of a tool call', 'approval of send']);
  });

  it('keeps the name of a wait of the workflow that ends with "/approval"', () => {
    expect(sectionRuns([start, opened('manager/approval')], 'waiting')).toEqual([{ name: 'Draft', status: 'waiting', waits: ['manager/approval'] }]);
  });
});

describe('the diagram of a run', () => {
  it('goes back to a section that runs again', async () => {
    const { t } = await testing();
    const run = await t.start('loop', {});
    await run.answer({ ok: false });
    await run.answer({ ok: false });
    expect(await diagram(t, run)).toBe(
      [
        'flowchart TD',
        '    start_([start])',
        '    s1["Draft<br/>completed, 3 runs"]:::completed',
        '    s2["Review<br/>waiting, 3 runs<br/>waited for: wait-1<br/>waited for: wait-2<br/>waited for: wait-3"]:::waiting',
        '    start_ --> s1',
        '    s1 -->|3 times| s2',
        '    s2 -->|2 times| s1',
        '    classDef completed fill:#dcfce7,stroke:#16a34a,color:#14532d',
        '    classDef waiting fill:#fef3c7,stroke:#d97706,color:#78350f',
      ].join('\n'),
    );
    await run.answer({ ok: true });
    expect(run.result).toBe(3);
    expect(await diagram(t, run)).toContain('    s2 --> end_');
  });

  it('shows the section that failed, and escapes its name', async () => {
    const { t } = await testing();
    const run = await t.start('broken', { mode: 'throw' });
    expect(run.status).toBe('failed');
    expect(run.error?.step).toBe('fail');
    const shown = await diagram(t, run);
    expect(shown).toContain('s1["Try #34;A#34; #38; #60;B#62;<br/>failed"]:::failed');
    expect(shown).toContain('end_([failed])');
  });

  it('shows a failed section whose error the workflow caught, and no wait from outside a section', async () => {
    const { t } = await testing();
    const run = await t.start('broken', { mode: 'catch' });
    expect(await path(t, run)).toEqual(['Try "A" & <B> | failed']);
    await run.answer({});
    expect(run.result).toBe('recovered');
    expect(await path(t, run)).toEqual(['Try "A" & <B> | failed', 'Recover | completed']);
  });

  it('shows the section in which a cancel or a timeout stopped the run', async () => {
    const { t } = await testing();
    const cancelled = await t.start('loop', {});
    await cancelled.cancel();
    expect((await path(t, cancelled)).at(-1)).toBe('Review | cancelled | wait-1');
    const late = await t.start('loop', {});
    await t.clock.advance('30d');
    expect(late.status).toBe('failed');
    expect((await path(t, late)).at(-1)).toBe('Review | failed | wait-1');
  });

  it.each([
    ['a section in an open section', 'nested', 'The section "Inner" starts while the section "Outer" is open.'],
    ['a name of two lines', 'name', 'A section needs a name of one line'],
  ])('refuses %s', async (_, mode, message) => {
    const { t } = await testing();
    const run = await t.start('broken', { mode });
    expect(run.error).toMatchObject({ code: 'invalid_input', message: expect.stringContaining(message) as string });
  });
});
