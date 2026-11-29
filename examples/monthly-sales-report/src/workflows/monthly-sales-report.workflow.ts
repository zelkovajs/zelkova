import { LlmClient, Workflow } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';

import { SalesQuery } from '../queries/crm.js';
import type { CustomerTotal } from '../queries/crm.js';

/** The result of a run: the draft of the model. */
export interface MonthlySalesReportResult {
  month: string;
  region: string;
  draft: string;
}

export const DRAFT_INSTRUCTIONS =
  'Write a one-page sales summary for the leadership team. Use Markdown. Name the customers with the largest totals.';

/**
 * Loads the sales of one region and month, and lets a model draft the summary.
 *
 * Milestone 1 stops at the draft. The approval and the saved report of the whitepaper's
 * example arrive in milestone 2.
 */
// #region workflow
@Workflow({
  name: 'monthly-sales-report',
  description: 'Summarize a month of sales for one region',
  input: SalesQuery,
  version: 1,
  permissions: ['reports:run'],
  timeout: '2h',
})
export class MonthlySalesReport {
  constructor(private readonly llm: LlmClient) {}

  async run(input: SalesQuery, ctx: WorkflowContext): Promise<MonthlySalesReportResult> {
    const rows = (await ctx.step('load-sales', () =>
      ctx.tools.call('sales_by_month', { month: input.month, region: input.region }),
    )) as CustomerTotal[];

    // The LLM provider saves the model turn as a step, so this call is not inside ctx.step.
    const draft = await this.llm.generate('draft-report', {
      instructions: DRAFT_INSTRUCTIONS,
      input: { month: input.month, region: input.region, sales: rows },
    });

    return { month: input.month, region: input.region, draft: draft.text };
  }
}
// #endregion workflow
