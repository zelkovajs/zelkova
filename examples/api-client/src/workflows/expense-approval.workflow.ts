import { Workflow } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';
import { z } from 'zod';

// #region workflow
export const ExpenseInput = z.object({
  amount: z.number().positive().describe('The amount of the expense'),
  purpose: z.string().min(1).max(200).describe('The reason for the expense'),
});
export type ExpenseInput = z.infer<typeof ExpenseInput>;

/** The result of a run. */
export interface ExpenseResult {
  amount: number;
  approved: boolean;
}

/**
 * Asks an approver to approve an expense. The HTTP API serves this workflow at
 * `POST /v1/workflows/expense-approval/runs`, and it validates the input with `ExpenseInput`.
 */
@Workflow({
  name: 'expense-approval',
  description: 'Ask an approver to approve an expense',
  input: ExpenseInput,
  version: 1,
  permissions: ['expenses:submit'],
  answerPermissions: ['expenses:approve'],
})
export class ExpenseApproval {
  async run(input: ExpenseInput, ctx: WorkflowContext): Promise<ExpenseResult> {
    const approved = await ctx.waitForInput({
      question: `Approve an expense of ${input.amount} for "${input.purpose}"?`,
      schema: z.boolean(),
      from: { permission: 'expenses:approve' },
      timeout: '3d',
    });
    return { amount: input.amount, approved };
  }
}
// #endregion workflow
