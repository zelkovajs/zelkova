import { afterEach, describe, expect, it } from 'vitest';

import { createTestingModule, fakeContext, fakeFileContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { TestCaller, TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { DRAFT_INSTRUCTIONS, MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';

const DRAFT = '# Sales summary\nAcme led November.';
const ALICE: TestCaller = { name: 'alice', permissions: roles['sales-analyst'] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };

let t: TestingModule | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A testing module with a fake crm context, a fake reports context and a scripted model. */
async function testing(reports = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } })) {
  t = await createTestingModule({
    workflows: [MonthlySalesReport],
    tools,
    roles,
    contexts: {
      crm: fakeContext(CrmContext, {
        salesByMonth: async () => [{ customer: 'Acme', total: 120_000 }],
      }),
      reports,
    },
    llm: scriptedLlm([{ text: DRAFT }]),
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

  it('saves no file when Bob rejects the report', async () => {
    const { t, reports } = await testing();

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });
    await run.answer({ approve: false }, { as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'rejected' });
    expect(await reports.list('monthly/')).toEqual([]);
    expect(t.toolCalls(run).map((call) => call.tool)).toEqual(['sales_by_month']);
  });

  it('refuses a caller without crm:read, and the model gets no call', async () => {
    const { t } = await testing();

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: { permissions: ['reports:run', 'model:default'] } });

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
