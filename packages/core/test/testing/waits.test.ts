import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Workflow, ZelkovaError } from '../../src/index.js';
import type { WorkflowContext } from '../../src/index.js';

import { createTestingModule } from '../../src/testing/index.js';
import type { TestCaller, TestingModule } from '../../src/testing/index.js';

// #region approval-workflow
@Workflow({
  name: 'expense-approval',
  description: 'Asks a manager to approve an expense.',
  input: z.object({ amount: z.number() }),
  version: 1,
  permissions: ['expenses:submit'],
})
class ExpenseApproval {
  async run(input: { amount: number }, ctx: WorkflowContext): Promise<unknown> {
    const approved = await ctx.waitForInput({
      question: `Approve an expense of ${input.amount}?`,
      schema: z.boolean(),
      from: { permission: 'expenses:approve' },
      timeout: '3d',
    });
    return { approved };
  }
}

// A test caller gets a permission only if a workflow, an operation or a model declares it.
@Workflow({
  name: 'expense-summary',
  description: 'Lists the open expenses for a manager.',
  input: z.object({}),
  version: 1,
  permissions: ['expenses:approve'],
})
class ExpenseSummary {
  async run(): Promise<unknown> {
    return [];
  }
}
// #endregion approval-workflow

const workflows = [ExpenseApproval, ExpenseSummary];

let t: TestingModule | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe('the waits of a test run', () => {
  it('starts a run as one caller, answers as a second caller, and reads the result', async () => {
    // #region answer-as-another-caller
    t = await createTestingModule({ workflows, tools: [] });
    const alice: TestCaller = { name: 'alice', permissions: ['expenses:submit'] };
    const bob: TestCaller = { name: 'bob', permissions: ['expenses:approve'] };

    const run = await t.start('expense-approval', { amount: 120 }, { as: alice });
    expect(run.status).toBe('waiting');
    expect(run.wait?.question).toBe('Approve an expense of 120?');

    await run.answer(true, { as: bob });
    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ approved: true });
    // #endregion answer-as-another-caller
    expect(run.wait).toBeUndefined();
  });

  it('refuses an answer from the starter when the wait needs a permission', async () => {
    t = await createTestingModule({ workflows, tools: [] });
    const run = await t.start('expense-approval', { amount: 5 }, { as: { name: 'alice', permissions: ['expenses:submit'] } });

    const refused = await run.answer(true).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ZelkovaError);
    expect((refused as ZelkovaError).code).toBe('permission_denied');
    expect(run.status).toBe('waiting');
  });

  it('cancels a waiting run as the starter, and refuses a cancel from another caller', async () => {
    // #region cancel
    t = await createTestingModule({ workflows, tools: [] });
    const run = await t.start('expense-approval', { amount: 40 }, { as: { name: 'alice', permissions: ['expenses:submit'] } });

    await run.cancel();
    expect(run.status).toBe('cancelled');
    // #endregion cancel

    const other = await t.start('expense-approval', { amount: 41 }, { as: { name: 'alice', permissions: ['expenses:submit'] } });
    const refused = await other.cancel({ as: { name: 'bob', permissions: ['expenses:approve'] } }).catch((error: unknown) => error);
    expect((refused as ZelkovaError).code).toBe('permission_denied');
    expect(other.status).toBe('waiting');
  });

  it('times out the wait when the test advances the clock, with no real delay', async () => {
    // #region timeout
    t = await createTestingModule({ workflows, tools: [] });
    const run = await t.start('expense-approval', { amount: 70 });

    await t.clock.advance('3d');
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('timeout');
    // #endregion timeout
  });

  it('restarts a waiting run, which then waits again and takes the answer', async () => {
    t = await createTestingModule({ workflows, tools: [] });
    const run = await t.start('expense-approval', { amount: 9 }, { as: { name: 'alice', permissions: ['expenses:submit'] } });
    const waitId = run.wait?.id;

    await run.restart();
    expect(run.status).toBe('waiting');
    expect(run.wait?.id).toBe(waitId);

    await run.answer(false, { as: { name: 'bob', permissions: ['expenses:approve'] } });
    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ approved: false });
  });

  it('answers a run of TestingModule.run as the account that started it', async () => {
    @Workflow({ name: 'confirm', description: 'Asks the starter.', input: z.object({}), version: 1, permissions: ['expenses:submit'] })
    class Confirm {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        return ctx.waitForInput({ question: 'Go?', schema: z.string() });
      }
    }
    t = await createTestingModule({ workflows: [Confirm], tools: [] });
    const started = await t.start('confirm', {});
    const run = t.run(started.id);

    expect(run.wait?.mayAnswer).toBe(true);
    await run.answer('yes');
    expect(run.result).toBe('yes');
  });
});
