import { afterEach, describe, expect, it } from 'vitest';

import { createTestingModule, fakeContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { DRAFT_INSTRUCTIONS, MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';

const ANALYST = { permissions: roles['sales-analyst'], name: 'analyst' };

let t: TestingModule | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe('MonthlySalesReport, with a fake context and a scripted model', () => {
  it('loads the sales in a step, and returns the draft of the model', async () => {
    t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools,
      roles,
      contexts: {
        crm: fakeContext(CrmContext, {
          salesByMonth: async () => [{ customer: 'Acme', total: 120_000 }],
        }),
      },
      llm: scriptedLlm([{ text: '# Sales summary\nAcme led November.' }]),
      caller: ANALYST,
    });

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ month: '2026-11', region: 'kr', draft: '# Sales summary\nAcme led November.' });
    expect(t.stepCalls(run)).toEqual([{ step: 'load-sales', calls: 1 }]);
    expect(t.toolCalls(run)).toEqual([
      { tool: 'sales_by_month', input: { month: '2026-11', region: 'kr' }, byModel: false, outcome: 'ok' },
    ]);
    const calls = t.modelCalls(run);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]?.request)).toContain(DRAFT_INSTRUCTIONS);
    expect(JSON.stringify(calls[0]?.request)).toContain('Acme');
  });

  it('refuses a caller without crm:read, and the model gets no call', async () => {
    t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools,
      roles,
      contexts: { crm: fakeContext(CrmContext, { salesByMonth: async () => [] }) },
      llm: scriptedLlm([{ text: 'unused' }]),
    });

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: { permissions: ['reports:run', 'model:default'] } });

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('permission_denied');
    expect(run.error?.step).toBe('load-sales');
    expect(t.modelCalls(run)).toEqual([]);
  });

  it('refuses a month that does not match the input schema, before a run starts', async () => {
    t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools,
      roles,
      contexts: { crm: fakeContext(CrmContext, {}) },
      llm: scriptedLlm([]),
      caller: ANALYST,
    });

    await expect(t.start('monthly-sales-report', { month: 'November', region: 'kr' })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
