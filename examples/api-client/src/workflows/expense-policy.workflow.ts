import { Workflow } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';
import { z } from 'zod';

/** The result of a run. */
export interface ExpensePolicy {
  /** The largest amount that an approver can approve alone. */
  limit: number;
}

/**
 * Returns the expense policy for an approver. The workflow declares the permission
 * `expenses:approve`, so the role `approver` can grant it.
 */
@Workflow({
  name: 'expense-policy',
  description: 'Read the expense policy',
  input: z.object({}),
  version: 1,
  permissions: ['expenses:approve'],
})
export class ExpensePolicyWorkflow {
  async run(_input: Record<string, never>, ctx: WorkflowContext): Promise<ExpensePolicy> {
    return ctx.step('read-policy', async () => ({ limit: 500 }));
  }
}
