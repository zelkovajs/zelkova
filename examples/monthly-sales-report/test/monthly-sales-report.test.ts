import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createTestingModule, fakeContext, fakeFileContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { ScriptedTurn, TestCaller, TestingModule } from '@zelkovajs/core/testing';

import { workflowDiagram } from '../../../packages/core/src/runtime/workflow-diagram.js';
import { CrmContext } from '../src/contexts/crm.context.js';
import type { Customer, ReminderRequest } from '../src/queries/crm.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { DRAFT_INSTRUCTIONS, MonthlySalesReport, ReportInput, SUMMARY_INSTRUCTIONS, currentMonth } from '../src/workflows/monthly-sales-report.workflow.js';

const DRAFT = '# Sales summary\nAcme led November.';
const ALICE: TestCaller = { name: 'alice', permissions: roles['sales-analyst'] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };

const ACME: Customer = {
  id: 1,
  name: 'Acme',
  email: 'billing@acme.example',
  region: 'kr',
  overdueInvoice: 'INV-2026-0912',
  overdueAmount: 15_000,
};
const REMINDER: ReminderRequest = { customerId: 1, invoice: 'INV-2026-0912', message: 'Please pay the invoice INV-2026-0912.' };

let t: TestingModule | undefined;
/** The input of each reminder that the fake crm context received. */
let reminders: ReminderRequest[] = [];

afterEach(async () => {
  await t?.close();
  t = undefined;
  reminders = [];
});

/** A testing module with a fake crm context, a fake reports context and a scripted model. */
async function testing(turns: ScriptedTurn[] = [{ text: DRAFT }]) {
  const reports = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
  const model = scriptedLlm(turns);
  t = await createTestingModule({
    workflows: [MonthlySalesReport],
    tools,
    roles,
    contexts: {
      crm: fakeContext(CrmContext, {
        salesByMonth: async () => [{ customer: 'Acme', total: 120_000, email: ACME.email }],
        customerByEmail: async ({ email }) => (email === ACME.email ? ACME : null),
        sendInvoiceReminder: async (input) => {
          reminders.push(input);
          return { id: reminders.length, customerId: input.customerId, invoice: input.invoice, createdAt: '2026-12-01 09:00:00+00' };
        },
      }),
      reports,
    },
    // The workflow drafts with `private`. The model `default` is the default model of the LLM provider.
    llm: { private: model, default: model },
    caller: ALICE,
  });
  return { t, reports };
}

describe('MonthlySalesReport, with fake contexts and a scripted model', () => {
  it('Alice starts, Bob approves, and the run saves the report file', async () => {
    // #region approval-test
    const { t, reports } = await testing();

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: ALICE });
    expect(run.status).toBe('waiting');
    expect(run.wait?.name).toBe('approve');
    expect(run.wait?.question).toContain('Publish the kr report for 2026-11?');
    expect(run.wait?.question).toContain(DRAFT);
    expect(await reports.read('monthly/kr/2026-11.md')).toBeNull();

    await run.answer({ approve: true }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'published', path: 'monthly/kr/2026-11.md' });
    expect(await reports.read('monthly/kr/2026-11.md')).toBe(DRAFT);
    // #endregion approval-test
    expect(run.sections).toEqual([
      { name: 'Load sales', status: 'completed', waits: [] },
      { name: 'Draft report', status: 'completed', waits: [] },
      { name: 'Approve', status: 'completed', waits: [{ name: 'approve', status: 'answered' }] },
      { name: 'Save report', status: 'completed', waits: [] },
    ]);
    expect(t.stepCalls(run)).toEqual([
      { step: 'load-sales', calls: 1 },
      { step: 'save-report', calls: 1 },
    ]);
    expect(t.toolCalls(run).map((call) => call.tool)).toEqual(['sales_by_month', 'save_report']);
    const calls = t.modelCalls(run);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]?.request)).toContain(DRAFT_INSTRUCTIONS);
    expect(JSON.stringify(calls[0]?.request)).toContain('Acme');
  });

  it('the model looks up a customer and asks for a reminder, Alice approves it, Bob approves the report, and the run completes', async () => {
    // #region tool-approval-test
    const { t, reports } = await testing([
      { toolCalls: [{ name: 'lookup_customer', input: { email: ACME.email } }] },
      { toolCalls: [{ name: 'send_invoice_reminder', input: REMINDER }] },
      { text: DRAFT },
    ]);

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: ALICE });

    // The read tool ran at once. The action tool waits for the approval of Alice, the starter.
    expect(run.status).toBe('waiting');
    expect(run.wait?.question).toContain('send_invoice_reminder');
    expect(run.wait?.question).toContain('INV-2026-0912');
    expect(reminders).toEqual([]);
    const approval = { name: 'draft-report/tool-2-1/approval', tool: 'send_invoice_reminder' };
    expect(run.sections.at(-1)).toEqual({ name: 'Draft report', status: 'waiting', waits: [{ ...approval, status: 'open' }] });
    await expect(run.approve({ as: BOB })).rejects.toMatchObject({ code: 'permission_denied' });

    await run.approve({ as: ALICE });
    expect(reminders).toEqual([REMINDER]);
    expect(run.sections[1]).toEqual({ name: 'Draft report', status: 'completed', waits: [{ ...approval, status: 'answered' }] });

    // The model wrote the draft. The run now waits for the report approver.
    expect(run.status).toBe('waiting');
    expect(run.wait?.name).toBe('approve');
    await run.answer({ approve: true }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'published', path: 'monthly/kr/2026-11.md' });
    expect(await reports.read('monthly/kr/2026-11.md')).toBe(DRAFT);
    expect(t.toolCalls(run).map(({ tool, byModel, outcome }) => ({ tool, byModel, outcome }))).toEqual([
      { tool: 'sales_by_month', byModel: false, outcome: 'ok' },
      { tool: 'lookup_customer', byModel: true, outcome: 'ok' },
      { tool: 'send_invoice_reminder', byModel: true, outcome: 'ok' },
      { tool: 'save_report', byModel: false, outcome: 'ok' },
    ]);
    // #endregion tool-approval-test
    const calls = t.modelCalls(run);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.request.tools?.map((tool) => tool.name)).toEqual(['lookup_customer', 'send_invoice_reminder']);
    // The model read the customer, with the overdue invoice, in its second turn.
    expect(JSON.stringify(calls[1]?.request)).toContain('INV-2026-0912');
  });

  it('sends no reminder when Alice declines it, and the model gets approval_refused', async () => {
    const { t } = await testing([
      { toolCalls: [{ name: 'send_invoice_reminder', input: REMINDER }] },
      { text: DRAFT },
    ]);

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: ALICE });
    await run.decline('Acme paid yesterday.', { as: ALICE });

    expect(reminders).toEqual([]);
    expect(run.wait?.name).toBe('approve');
    expect(t.toolCalls(run).find((call) => call.tool === 'send_invoice_reminder')?.outcome).toBe('approval_refused');
    expect(JSON.stringify(t.modelCalls(run)[1]?.request)).toContain('Acme paid yesterday.');
  });

  it('saves no file when Bob rejects the report', async () => {
    const { t, reports } = await testing();

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });
    await run.answer({ approve: false }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'rejected' });
    expect(await reports.list('monthly/')).toEqual([]);
    expect(t.toolCalls(run).map((call) => call.tool)).toEqual(['sales_by_month']);
    expect(run.sections.map(({ name }) => name)).toEqual(['Load sales', 'Draft report', 'Approve']);
  });

  it('shows each section one time after a restart', async () => {
    const { t } = await testing();

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });
    await run.restart();
    expect(run.sections.map(({ name, status }) => [name, status])).toEqual([
      ['Load sales', 'completed'],
      ['Draft report', 'completed'],
      ['Approve', 'waiting'],
    ]);

    await run.answer({ approve: true }, { as: BOB });
    expect(run.sections.map(({ name }) => name)).toEqual(['Load sales', 'Draft report', 'Approve', 'Save report']);
  });

  it('defines its diagram in run(), and each run follows the arrows of the diagram', async () => {
    const { diagram } = workflowDiagram(MonthlySalesReport.prototype.run);
    expect(diagram).toEqual({
      sections: ['Load sales', 'Supplier report', 'Draft report', 'Approve', 'Save report'],
      arrows: [
        { from: 0, to: 1 },
        { from: 1, to: 2, when: 'input.supplier' },
        { from: 2, to: 3 },
        { from: 1, to: 3, when: '!input.supplier' },
        { from: 3, to: 4 },
        { from: 4, to: 5, when: 'approve' },
        { from: 4, to: 6, when: '!approve' },
        { from: 5, to: 6 },
      ],
    });

    for (const approve of [true, false]) {
      const { t } = await testing();
      const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });
      await run.answer({ approve }, { as: BOB });
      const path = [0, ...run.sections.map(({ name }) => diagram!.sections.indexOf(name) + 1), diagram!.sections.length + 1];
      for (const [index, to] of path.slice(1).entries()) expect(diagram!.arrows).toContainEqual(expect.objectContaining({ from: path[index], to }));
      await t.close();
    }
  });

  it('refuses a caller without crm:read, and the model gets no call', async () => {
    const { t } = await testing();

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: { permissions: ['reports:run', 'model:private'] } });

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('permission_denied');
    expect(run.error?.step).toBe('load-sales');
    expect(t.modelCalls(run)).toEqual([]);
  });

  it('refuses a month that does not match the input schema, before a run starts', async () => {
    const { t } = await testing();

    await expect(t.start('monthly-sales-report', { month: 'November', region: 'kr' })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('MonthlySalesReport, every night', () => {
  it('takes the month in the time zone of the region', () => {
    // 2026-11-30 16:00 UTC is 2026-12-01 01:00 in Seoul, and still November in New York and Berlin.
    const now = new Date('2026-11-30T16:00:00Z');
    expect(currentMonth('kr', now)).toBe('2026-12');
    expect(currentMonth('us', now)).toBe('2026-11');
    expect(currentMonth('eu', now)).toBe('2026-11');
  });

  it('gives sendReminders the default true in the input schema, so the schedule form of the console shows a ticked box', () => {
    const schema = z.toJSONSchema(ReportInput, { io: 'input' }) as { properties: Record<string, { default?: unknown }>; required?: string[] };
    expect(schema.properties['sendReminders']?.default).toBe(true);
    expect(schema.required).toEqual(['region']);
  });

  it('a schedule fires at 02:00 Asia/Seoul, the run acts as the service account, and the model gets no action tool', async () => {
    // #region schedule-test
    const { t } = await testing();
    const schedule = await t.schedules.create({
      name: 'nightly-kr-report',
      workflow: 'monthly-sales-report',
      input: { region: 'kr', sendReminders: false },
      when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' },
      runAs: { name: 'nightly-reports', via: 'service-credentials', permissions: roles['sales-analyst'] },
    });

    await t.clock.advance('1d');

    const requests = await t.logs({ kind: ['request'] });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.meta).toMatchObject({ trigger: 'schedule', scheduleId: schedule.id });
    expect(requests[0]?.accountId).toBe(schedule.runAs);
    const run = t.run(requests[0]!.runId!);
    expect(run.status).toBe('waiting');
    expect(run.wait?.question).toMatch(/^Publish the kr report for \d{4}-\d{2}\?/);
    // #endregion schedule-test
    // The scheduler checks the due time once each tick of one hour, so the run starts between 02:00 and 03:00.
    const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', hourCycle: 'h23' }).format(new Date(requests[0]!.at));
    expect(hour).toBe('02');
    const calls = t.modelCalls(run);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.tools?.map((tool) => tool.name)).toEqual(['lookup_customer']);
    expect(JSON.stringify(calls[0]?.request)).toContain(SUMMARY_INSTRUCTIONS);
    expect(JSON.stringify(calls[0]?.request)).not.toContain('send_invoice_reminder');
  });
});
