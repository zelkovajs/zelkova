import { LlmClient, Workflow } from '@zelkovajs/core';
import type { FileInfo, WorkflowContext } from '@zelkovajs/core';
import { z } from 'zod';

import { SalesQuery } from '../queries/crm.js';
import type { CustomerTotal } from '../queries/crm.js';

/** The result of a run: the path of the saved report, or the rejection of the approver. */
export type MonthlySalesReportResult = { status: 'published'; path: string } | { status: 'rejected' };

export const DRAFT_INSTRUCTIONS =
  'Write a one-page sales summary for the leadership team. Use Markdown. Name the customers with the largest totals. ' +
  'Look up each customer of the month by email with lookup_customer. ' +
  'If a customer has an overdue invoice, send one reminder for that invoice with send_invoice_reminder, ' +
  'and state the reminder in the summary. A person approves each reminder before it goes out.';

/** The tools that the model may call in `draft-report`. */
export const DRAFT_TOOLS = ['lookup_customer', 'send_invoice_reminder'] as const;

/** The answer of the approver. */
export const Approval = z.object({ approve: z.boolean().describe('Publish the report') });

/** The path of the saved report, for example `monthly/kr/2026-11.md`. */
export function reportPath(input: SalesQuery): string {
  return `monthly/${input.region}/${input.month}.md`;
}

/**
 * Loads the sales of one region and month, and lets a model draft the summary. Then a
 * report approver approves the draft, and the run saves it in the `reports` context.
 *
 * Version 2 added the wait `approve` and the step `save-report` of milestone 2. Version 3
 * offers two tools to the model in `draft-report`: `lookup_customer` and the action tool
 * `send_invoice_reminder`. The starter of the run approves each reminder in the console.
 * Then the report approver approves the report.
 */
// #region workflow
@Workflow({
  name: 'monthly-sales-report',
  description: 'Summarize a month of sales for one region and file the report',
  input: SalesQuery,
  version: 3,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  timeout: '2h',
})
export class MonthlySalesReport {
  constructor(private readonly llm: LlmClient) {}

  async run(input: SalesQuery, ctx: WorkflowContext): Promise<MonthlySalesReportResult> {
    const rows = (await ctx.step('load-sales', () =>
      ctx.tools.call('sales_by_month', { month: input.month, region: input.region }),
    )) as CustomerTotal[];

    // The LLM provider saves each model turn and each tool call as a step, so this call
    // is not inside ctx.step. A call of send_invoice_reminder waits for the approval of
    // the starter, because the call has no `approval` field.
    const draft = await this.llm.generate('draft-report', {
      instructions: DRAFT_INSTRUCTIONS,
      input: { month: input.month, region: input.region, sales: rows },
      tools: DRAFT_TOOLS,
    });

    // A report approver answers. The analyst who started the run cannot approve it.
    const { approve } = await ctx.waitForInput({
      name: 'approve',
      question: `Publish the ${input.region} report for ${input.month}?\n\n${draft.text}`,
      schema: Approval,
      from: { permission: 'reports:approve', excludeStarter: true },
      timeout: '3d',
    });
    if (!approve) return { status: 'rejected' };

    const file = (await ctx.step('save-report', () =>
      ctx.tools.call('save_report', { path: reportPath(input), body: draft.text, contentType: 'text/markdown' }),
    )) as FileInfo;
    return { status: 'published', path: file.path };
  }
}
// #endregion workflow
