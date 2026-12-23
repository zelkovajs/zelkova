import { readFile } from 'node:fs/promises';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { WorkflowContext } from '@zelkovajs/core';
import { createTestingModule, fakeContext, fakeFileContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { ScriptedTurn, TestCaller, TestRun, TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { SupplierContext } from '../src/contexts/supplier.context.js';
import type { Customer } from '../src/queries/crm.js';
import { roles, supplierRoles } from '../src/roles.js';
import { SaveSupplierReport } from '../src/tools/save-supplier-report.tool.js';
import { tools } from '../src/tools/index.js';
import { MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';
import { MonthlySalesReportNodes } from './support/nodes/monthly-sales-report.nodes.js';
import { NodeWorkflow, checkFlow, edgesOf, exit, flowOf, mermaid } from './support/nodes/nodes.js';
import type { NodeContext } from './support/nodes/nodes.js';
import { SUPPLIER_CSV } from './support/supplier-portal.js';

// The tests of the prototype of the workflow nodes (#922). They compare the port with
// the current workflow. docs/decisions/0013-workflow-nodes.md states the result.

/** Drafts until the reviewer is content, so the flow has a loop. */
@NodeWorkflow<Loop, z.ZodObject, number>({
  name: 'loop',
  description: 'A flow with a loop',
  input: z.object({}),
  version: 1,
  permissions: [],
  flow: { start: 'draft', draft: 'review', review: { again: 'draft', done: 'end' } },
})
class Loop {
  declare run: (input: unknown, ctx: WorkflowContext) => Promise<unknown>;

  async draft(data: unknown, ctx: NodeContext<unknown>) {
    const round = typeof data === 'number' ? data + 1 : 1;
    return ctx.step('write', async () => round);
  }

  async review(round: number, ctx: NodeContext<unknown>) {
    const { ok } = await ctx.waitForInput({ question: `Is draft ${round} good?`, schema: z.object({ ok: z.boolean() }) });
    return ok ? exit('done', round) : exit('again', round);
  }
}

/** The number of times that the body of `Unstable.pick` ran. */
let picks = 0;

/** A node that breaks the replay rule: a second execution of its body takes the other exit. */
@NodeWorkflow<Unstable, z.ZodObject, string>({
  name: 'unstable',
  description: 'A flow with an exit that changes at a replay',
  input: z.object({}),
  version: 1,
  permissions: [],
  flow: { start: 'pick', pick: { first: 'ask', later: 'end' }, ask: 'end' },
})
class Unstable {
  declare run: () => Promise<unknown>;

  async pick() {
    picks += 1;
    return picks === 1 ? exit('first', 'first') : exit('later', 'later');
  }

  async ask(picked: string, ctx: NodeContext<unknown>) {
    await ctx.waitForInput({ question: 'Continue?', schema: z.object({}) });
    return picked;
  }
}

describe('the checks of a flow', () => {
  const check = (flow: Parameters<typeof checkFlow>[0]) => () => checkFlow(flow, (name) => ['a', 'b', 'c'].includes(name));

  it('accepts a flow with a branch and a loop', () => {
    expect(check({ start: 'a', a: { next: 'b', stop: 'end' }, b: 'a' })).not.toThrow();
  });

  it.each([
    ['a node with no method', { start: 'x', x: 'end' }, 'The node "x" has no method.'],
    ['a target that is not a node', { start: 'a', a: 'b' }, '"a" goes to "b", which is not a node of the flow.'],
    ['an exit with no target', { start: 'a', a: { ok: 'end', bad: '' } }, 'The exit "bad" of "a" goes to "", which is not a node of the flow.'],
    ['a node that nothing reaches', { start: 'a', a: 'end', b: 'end' }, 'Nothing reaches the node "b".'],
    ['a loop with no path to the end', { start: 'a', a: 'b', b: 'a' }, 'The node "b" has no path to the end.'],
    ['a flow with no start', { a: 'end' }, 'The flow has no start.'],
    ['a node with the name "end"', { start: 'a', a: 'end', end: 'a' }, 'The name "end" is the end of the flow, not a node.'],
  ])('refuses %s', (_, flow, problem) => {
    expect(check(flow as Parameters<typeof checkFlow>[0])).toThrow(problem);
  });

  it('refuses the class at its definition, before a run', () => {
    const decorate = NodeWorkflow<never>({ name: 'x', description: 'x', input: z.object({}), version: 1, permissions: [], flow: { start: 'a', a: 'end' } as never });
    expect(() => decorate(class {})).toThrow('The node "a" has no method.');
  });
});

describe('the flow of a class', () => {
  it('gives the nodes and the edges without a run', () => {
    expect(edgesOf(flowOf(MonthlySalesReportNodes))).toEqual([
      { from: 'start', to: 'loadSales' },
      { from: 'loadSales', exit: 'withSupplier', to: 'supplierReport' },
      { from: 'loadSales', exit: 'salesOnly', to: 'draft' },
      { from: 'supplierReport', to: 'draft' },
      { from: 'draft', to: 'approve' },
      { from: 'approve', exit: 'approved', to: 'save' },
      { from: 'approve', exit: 'rejected', to: 'end' },
      { from: 'save', to: 'end' },
    ]);
  });

  it('gives the diagram of the decision record', async () => {
    const record = await readFile(new URL('../../../docs/decisions/0013-workflow-nodes.md', import.meta.url), 'utf8');
    expect(record).toContain(mermaid(flowOf(MonthlySalesReportNodes)));
  });
});

describe('a node run', () => {
  /** A context that records each name and saves nothing. */
  function recorder(answers: unknown[] = []) {
    const names: string[] = [];
    const ctx = {
      step: (name: string, fn: () => Promise<unknown>) => (names.push(name), fn()),
      waitForInput: async ({ name }: { name: string }) => (names.push(name), answers.shift()),
    } as unknown as WorkflowContext;
    return { names, ctx };
  }

  it('gives each run of a node in a loop its own step names and wait names', async () => {
    const { names, ctx } = recorder([{ ok: false }, { ok: true }]);
    expect(await new Loop().run({}, ctx)).toBe(2);
    expect(names).toEqual([
      'draft/write', 'draft/$exit', 'review/wait-1', 'review/$exit',
      'draft.2/write', 'draft.2/$exit', 'review.2/wait-1', 'review.2/$exit',
    ]);
  });

  it.each([
    ['an unknown exit', exit('typo', null), { ok: 'end' }, 'typo'],
    ['plain data from a node with several exits', 5, { ok: 'end' }, null],
    ['an exit from a node with one target', exit('ok', null), 'end', 'ok'],
  ])('fails at %s, if the types did not stop it', async (_, returned, targets, taken) => {
    class Wrong {
      declare run: (input: unknown, ctx: WorkflowContext) => Promise<unknown>;
      async a() {
        return returned;
      }
    }
    NodeWorkflow<never>({ name: 'x', description: 'x', input: z.object({}), version: 1, permissions: [], flow: { start: 'a', a: targets } as never })(Wrong);
    await expect(new Wrong().run({}, recorder().ctx)).rejects.toMatchObject({ code: 'non_retryable', details: { node: 'a', exit: taken } });
  });
});

const DRAFT = '# Sales summary\nAcme led November.';
const ALICE: TestCaller = { name: 'alice', permissions: [...roles['sales-analyst'], ...supplierRoles['supplier-reader']] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };
const ACME: Customer = { id: 1, name: 'Acme', email: 'billing@acme.example', region: 'kr', overdueInvoice: 'INV-2026-0912', overdueAmount: 15_000 };
const INPUT = { month: '2026-11', region: 'kr' };

let t: TestingModule | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A testing module with the current workflow and the port. The two take the same turns. */
async function testing(turns: ScriptedTurn[] = [{ text: DRAFT }]) {
  picks = 0;
  const reports = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
  const model = scriptedLlm([...turns, ...turns]);
  t = await createTestingModule({
    workflows: [MonthlySalesReport, MonthlySalesReportNodes, Loop, Unstable],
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

/** Everything that the two versions must have in common. */
async function observe({ t, reports }: Awaited<ReturnType<typeof testing>>, run: TestRun, question: string | undefined) {
  const files = await reports.list('');
  return {
    status: run.status,
    result: run.result,
    question,
    toolCalls: t.toolCalls(run),
    // The scripted model numbers its tool calls over both runs.
    modelCalls: JSON.parse(JSON.stringify(t.modelCalls(run)).replace(/call_\d+_/g, 'call_')) as unknown,
    files: await Promise.all(files.map(async (path) => [path, await reports.read(path)])),
  };
}

describe('the port of monthly-sales-report', () => {
  const REMINDER_TURNS: ScriptedTurn[] = [
    { toolCalls: [{ name: 'lookup_customer', input: { email: ACME.email } }] },
    { toolCalls: [{ name: 'send_invoice_reminder', input: { customerId: 1, invoice: 'INV-2026-0912', message: 'Please pay.' } }] },
    { text: DRAFT },
  ];

  it.each([
    { path: 'approved, without the supplier report', input: INPUT, approve: true, turns: undefined },
    { path: 'approved, with the supplier report', input: { ...INPUT, supplier: true }, approve: true, turns: undefined },
    { path: 'rejected', input: INPUT, approve: false, turns: undefined },
    { path: 'approved, with a reminder of the model', input: INPUT, approve: true, turns: REMINDER_TURNS },
    { path: 'approved, without a month and reminders', input: { region: 'kr', sendReminders: false }, approve: true, turns: undefined },
  ])('gives the result of the current workflow: $path', async ({ input, approve, turns }) => {
    const app = await testing(turns);
    const observed = [];
    // The port runs first. Its files then come from the port, not from the current workflow.
    for (const workflow of ['monthly-sales-report-nodes', 'monthly-sales-report']) {
      const run = await app.t.start(workflow, input, { as: ALICE });
      if (turns !== undefined) await run.approve({ as: ALICE });
      const question = run.wait?.question;
      await run.answer({ approve }, { as: BOB });
      observed.push(await observe(app, run, question));
    }
    expect(observed[0]).toEqual(observed[1]);
    expect(observed[0]).toMatchObject({ status: 'succeeded', result: { status: approve ? 'published' : 'rejected' } });
  });

  it('takes the same path after a restart in the middle, and repeats no step and no model call', async () => {
    const { t } = await testing();
    const run = await t.start('monthly-sales-report-nodes', { ...INPUT, supplier: true }, { as: ALICE });
    const waitId = run.wait?.id;

    await run.restart();
    expect(run.wait?.id).toBe(waitId);
    await run.answer({ approve: true }, { as: BOB });

    expect(run.result).toEqual({ status: 'published', path: 'monthly/kr/2026-11.md' });
    expect(t.modelCalls(run)).toHaveLength(1);
    expect(t.stepCalls(run)).toEqual(
      [
        'loadSales/load-sales', 'loadSales/$exit', 'supplierReport/supplier-report', 'supplierReport/$exit',
        'draft/$exit', 'approve/$exit', 'save/save-report', 'save/$exit',
      ].map((step) => ({ step, calls: 1 })),
    );
  });

  it('keeps the saved exit after a restart, also if the node now returns a different exit', async () => {
    const { t } = await testing();
    const run = await t.start('unstable', {});
    expect(run.wait?.name).toBe('ask/wait-1');

    await run.restart();
    expect(picks).toBe(2);
    await run.answer({});

    expect(run.result).toBe('first');
  });

  it('runs a loop on the engine', async () => {
    const { t } = await testing();
    const run = await t.start('loop', {});
    await run.answer({ ok: false });
    expect(run.wait?.name).toBe('review.2/wait-1');
    await run.answer({ ok: true });
    expect(run.result).toBe(2);
  });
});
