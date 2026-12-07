import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { LlmClient, Workflow, ZelkovaError } from '../../src/index.js';
import type { WorkflowContext } from '../../src/index.js';
import type { ModelAdapter, ModelResponse } from '@zelkovajs/adapter-kit/contracts';

import { createTestingModule, scriptedLlm } from '../../src/testing/index.js';
import type { TestCaller, TestingModule, TestingOptions } from '../../src/testing/index.js';

// SPECS.md, section "LLM provider", check 6 and acceptance tests 5, 6, 12 and 18, and
// section "Testing module", part "Budgets". Each test runs on the testing module.

/** A model that answers each call with 500 output tokens. With `PRICE`, each call costs 1 USD. */
function paidModel(): ModelAdapter & { calls: number } {
  const model = {
    calls: 0,
    capabilities: { tools: false, structuredOutput: false, contextTokens: 100_000 },
    async open() {},
    async close() {},
    async complete(): Promise<ModelResponse> {
      model.calls += 1;
      return { content: [{ type: 'text', text: `Answer ${model.calls}.` }], stopReason: 'end', usage: { inputTokens: 0, outputTokens: 500 } };
    },
  };
  return model;
}

/** 2,000 USD per million output tokens: 500 output tokens cost 1 USD. */
const PRICE = { inputPerMTok: 0, outputPerMTok: 2_000 };

/** The body of each workflow of the test. Each test sets it. */
type Script = (ctx: WorkflowContext, llm: LlmClient) => Promise<unknown>;
let script: Script = async () => null;

const input = z.object({});

@Workflow({ name: 'monthly-sales-report', description: 'Runs the script of the test.', input, version: 1, permissions: ['reports:run'] })
class MonthlySalesReport {
  constructor(private readonly llm: LlmClient) {}

  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx, this.llm);
  }
}

@Workflow({ name: 'weekly-digest', description: 'Runs the script of the test.', input, version: 1, permissions: ['reports:run'] })
class WeeklyDigest {
  constructor(private readonly llm: LlmClient) {}

  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx, this.llm);
  }
}

const alice: TestCaller = { name: 'alice', permissions: ['reports:run', 'model:default'] };
const bob: TestCaller = { name: 'bob', permissions: ['reports:run', 'model:default'] };

const modules: TestingModule[] = [];

afterEach(async () => {
  for (const made of modules.splice(0)) await made.close();
  script = async () => null;
});

async function testing(options: Partial<TestingOptions> = {}): Promise<TestingModule> {
  const made = await createTestingModule({ workflows: [MonthlySalesReport, WeeklyDigest], tools: [], caller: alice, ...options });
  modules.push(made);
  return made;
}

/** The code and the details of the error of `fn`, or the result. */
async function outcome(fn: () => Promise<{ text: string }>): Promise<unknown> {
  try {
    return (await fn()).text;
  } catch (error) {
    if (error instanceof ZelkovaError) return { code: error.code, details: error.details };
    throw error;
  }
}

const ask = (llm: LlmClient, name: string) => outcome(() => llm.generate(name, { instructions: 'Draft.', input: 'x' }));

describe('model budgets', () => {
  it("acceptance 5 and done means: when Alice's account budget is spent, her next call fails and Bob's calls go on", async () => {
    const model = paidModel();
    const t = await testing({ llm: model, prices: { default: { inputPerMTok: 0, outputPerMTok: 20_000 } } });
    script = async (_ctx, llm) => ask(llm, 'draft');
    const first = await t.start('monthly-sales-report', {});
    expect(first.result).toBe('Answer 1.');
    // Alice spent 10 USD this month. A budget of 10 USD for her account is spent.
    const alicesAccount = (await t.logs({ run: first }))[0]!.accountId;
    await t.budgets.set({ scope: 'account', target: alice, limitUsd: 10 });

    const refused = await t.start('weekly-digest', {});
    expect(refused.result).toEqual({
      code: 'budget_exceeded',
      details: { scope: 'account', target: alicesAccount, limitUsd: 10, spentUsd: 10 },
    });
    expect(model.calls).toBe(1);

    const bobs = await t.start('weekly-digest', {}, { as: bob });
    expect(bobs.result).toBe('Answer 2.');
  });

  it('acceptance 6: a run budget of 1 USD for monthly-sales-report stops the second call of each of its runs, and no other workflow', async () => {
    const model = paidModel();
    const t = await testing({ llm: model, prices: { default: PRICE } });
    await t.budgets.set({ scope: 'run', target: 'monthly-sales-report', limitUsd: 1 });
    script = async (_ctx, llm) => [await ask(llm, 'first'), await ask(llm, 'second')];

    const limited = await t.start('monthly-sales-report', {});
    expect(limited.result).toEqual([
      'Answer 1.',
      { code: 'budget_exceeded', details: { scope: 'run', target: 'monthly-sales-report', limitUsd: 1, spentUsd: 1 } },
    ]);
    // The budget counts each run alone, so a new run of the workflow makes its first call.
    expect((await t.start('monthly-sales-report', {})).result).toEqual(['Answer 2.', expect.objectContaining({ code: 'budget_exceeded' })]);
    expect((await t.start('weekly-digest', {})).result).toEqual(['Answer 3.', 'Answer 4.']);
  });

  it('a budget of a specific target overrides the budget of *', async () => {
    const t = await testing({ llm: paidModel(), prices: { default: PRICE } });
    await t.budgets.set({ scope: 'workflow', target: '*', limitUsd: 0 });
    await t.budgets.set({ scope: 'workflow', target: 'weekly-digest', limitUsd: 100 });
    script = async (_ctx, llm) => ask(llm, 'draft');

    expect((await t.start('weekly-digest', {})).result).toBe('Answer 1.');
    expect((await t.start('monthly-sales-report', {})).result).toEqual({
      code: 'budget_exceeded',
      details: { scope: 'workflow', target: '*', limitUsd: 0, spentUsd: 0 },
    });
  });

  it('acceptance 12: no budget refuses a model without a price', async () => {
    const t = await testing({ llm: paidModel() });
    await t.budgets.set({ scope: 'account', target: '*', limitUsd: 0 });
    script = async (_ctx, llm) => ask(llm, 'draft');

    expect((await t.start('monthly-sales-report', {})).result).toBe('Answer 1.');
  });

  it('acceptance 18: an account budget of 0 refuses the call, the scripted model is not called, and the run fails without a retry', async () => {
    script = async (_ctx, llm) => llm.generate('draft', { instructions: 'Draft.', input: 'x' });
    // The documentation website imports these regions: docs/site/guides/testing.md.
    // #region budget-module
    const t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools: [],
      caller: alice,
      llm: scriptedLlm([{ text: 'unused' }]),
      // A budget applies only to a model with a price.
      prices: { default: { inputPerMTok: 3, outputPerMTok: 15 } },
    });
    // #endregion budget-module
    modules.push(t);
    // #region budget-test
    await t.budgets.set({ scope: 'account', target: alice, limitUsd: 0 });

    const run = await t.start('monthly-sales-report', {});

    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'budget_exceeded', step: 'draft/turn-1' });
    expect(t.modelCalls(run)).toEqual([]);
    // #endregion budget-test
    const entries = (await t.logs({ kind: ['admin'] })).filter((entry) => String(entry.meta?.['action']).startsWith('budget.'));
    expect(entries.map((entry) => entry.meta)).toEqual([
      { action: 'budget.set', scope: 'account', target: expect.stringMatching(/^acc_/), after: 0 },
    ]);
  });

  it('replays a saved turn after a restart when the budget is spent, and refuses the next adapter call', async () => {
    const model = paidModel();
    const t = await testing({ llm: model, prices: { default: PRICE } });
    script = async (ctx, llm) => {
      const first = await ask(llm, 'first');
      await ctx.waitForInput({ question: 'Go on?', schema: z.boolean() });
      return [first, await ask(llm, 'second')];
    };
    const run = await t.start('monthly-sales-report', {});
    expect(run.status).toBe('waiting');

    await t.budgets.set({ scope: 'account', target: alice, limitUsd: 1 });
    await run.restart();
    await run.answer(true);

    expect(run.result).toEqual(['Answer 1.', expect.objectContaining({ code: 'budget_exceeded' })]);
    expect(model.calls).toBe(1);
  });

  it('budgets.set refuses a workflow that the test does not register, and removes a budget with null', async () => {
    const t = await testing({ llm: paidModel(), prices: { default: PRICE } });
    await expect(t.budgets.set({ scope: 'workflow', target: 'payroll', limitUsd: 1 })).rejects.toMatchObject({ code: 'not_found' });

    await t.budgets.set({ scope: 'account', target: alice, limitUsd: 0 });
    await t.budgets.set({ scope: 'account', target: alice, limitUsd: null });
    script = async (_ctx, llm) => ask(llm, 'draft');
    expect((await t.start('monthly-sales-report', {})).result).toBe('Answer 1.');
    const actions = (await t.logs({ kind: ['admin'] })).map((entry) => String(entry.meta?.['action']));
    expect(actions.filter((action) => action.startsWith('budget.'))).toEqual(['budget.set', 'budget.remove']);
  });
});
