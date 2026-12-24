import { LlmClient, Workflow } from '@zelkovajs/core';
import type { FileInfo, WorkflowContext } from '@zelkovajs/core';
import { z } from 'zod';

import { Month, Region } from '../queries/crm.js';
import type { CustomerTotal, SalesQuery } from '../queries/crm.js';
import type { SupplierReport } from '../tools/save-supplier-report.tool.js';

/** The result of a run: the path of the saved report, or the rejection of the approver. */
export type MonthlySalesReportResult = { status: 'published'; path: string } | { status: 'rejected' };

/** The instructions of the model in `draft-report`, without reminders. */
export const SUMMARY_INSTRUCTIONS =
  'Write a one-page sales summary for the leadership team. Use Markdown. Name the customers with the largest totals. ' +
  'Look up each customer of the month by email with lookup_customer.';

/** The instructions of the model in `draft-report` when the run may send reminders. */
export const DRAFT_INSTRUCTIONS =
  SUMMARY_INSTRUCTIONS +
  ' If a customer has an overdue invoice, send one reminder for that invoice with send_invoice_reminder, ' +
  'and state the reminder in the summary. A person approves each reminder before it goes out.';

/** The tools that the model may call in `draft-report` when the run may send reminders. */
export const DRAFT_TOOLS = ['lookup_customer', 'send_invoice_reminder'] as const;

/** The tools of `draft-report` when the run sends no reminders. The model gets no action tool. */
export const SUMMARY_TOOLS = ['lookup_customer'] as const;

/** The input of the workflow. A schedule gives no month, so the run uses the current month. */
export const ReportInput = z.object({
  month: Month.optional().describe('The month of the report, for example 2026-11. The default is the current month in the region.'),
  region: Region,
  sendReminders: z.boolean().default(true).describe('Let the model ask for invoice reminders.'),
  model: z
    .enum(['private', 'default'])
    .default('private')
    .describe('The model that drafts the report. The crm context approves only private.'),
  supplier: z
    .boolean()
    .default(false)
    .describe('Add the numbers of the supplier report from the supplier portal. The application needs the browser connection supplier-portal.'),
});
export type ReportInput = z.output<typeof ReportInput>;

/** The time zone of each region. The default month of a run is the month in this time zone. */
export const REGION_TIME_ZONES: Record<SalesQuery['region'], string> = {
  kr: 'Asia/Seoul',
  us: 'America/New_York',
  eu: 'Europe/Berlin',
};

/** The month of `now` in the time zone of the region, for example `2026-11`. */
export function currentMonth(region: SalesQuery['region'], now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: REGION_TIME_ZONES[region], year: 'numeric', month: '2-digit' }).formatToParts(now);
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}`;
}

/** The answer of the approver. */
export const Approval = z.object({ approve: z.boolean().describe('Publish the report') });

/** The Markdown section of the supplier report, with a row for each product and the total. */
export function supplierSection(month: string, rows: SupplierReport['rows']): string {
  const lines = rows.map((row) => `| ${row.product} | ${row.units} | ${row.amount} |`);
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  return [`## Supplier report for ${month}`, '', '| Product | Units | Amount |', '| --- | --- | --- |', ...lines, '', `Total amount: ${total}`].join('\n');
}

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
 *
 * Version 4 makes `month` optional, for a schedule: the default is the current month in
 * the time zone of the region. The optional `sendReminders` has the default `true`. With
 * `false`, the model gets only `lookup_customer`. A nightly run then does not wait for an
 * approval that only the starter can give, because a service account cannot answer.
 *
 * Version 6 adds the optional `supplier` of milestone 7, with the default `false`. With
 * `true`, the step `supplier-report` downloads the supplier report of the month from the
 * supplier portal and saves the file. The report then ends with the numbers of that file.
 *
 * Version 7 gives a name to each part of the workflow with `ctx.section`. The console draws
 * the diagram of the workflow from these sections.
 */
// #region workflow
@Workflow({
  name: 'monthly-sales-report',
  description: 'Summarize a month of sales for one region and file the report',
  input: ReportInput,
  version: 7,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  timeout: '2h',
})
export class MonthlySalesReport {
  constructor(private readonly llm: LlmClient) {}

  async run(input: ReportInput, ctx: WorkflowContext): Promise<MonthlySalesReportResult> {
    const { region } = input;

    const { month, rows } = await ctx.section('Load sales', async () => {
      // A step saves the month, so a replay of the run uses the same month.
      const month = input.month ?? (await ctx.step('month', async () => currentMonth(region, new Date())));
      const rows = (await ctx.step('load-sales', () => ctx.tools.call('sales_by_month', { month, region }))) as CustomerTotal[];
      return { month, rows };
    });

    // #region supplier-step
    // The browser operation runs in this step. If the session check fails, the step
    // waits for the owner of the connection to log in again, and then runs again.
    const supplier = input.supplier
      ? await ctx.section('Supplier report', async () =>
          (await ctx.step('supplier-report', () => ctx.tools.call('save_supplier_report', { month }))) as SupplierReport,
        )
      : null;
    // #endregion supplier-step

    // #region draft-section
    // The LLM provider saves each model turn and each tool call as a step, so this call
    // is not inside ctx.step. A call of send_invoice_reminder waits for the approval of
    // the starter, because the call has no `approval` field.
    const draft = await ctx.section('Draft report', () =>
      this.llm.generate('draft-report', {
        model: input.model,
        instructions: input.sendReminders ? DRAFT_INSTRUCTIONS : SUMMARY_INSTRUCTIONS,
        input: { month, region, sales: rows },
        tools: input.sendReminders ? DRAFT_TOOLS : SUMMARY_TOOLS,
      }),
    );
    // #endregion draft-section
    const body = supplier === null ? draft.text : `${draft.text}\n\n${supplierSection(month, supplier.rows)}`;

    // A report approver answers. The analyst who started the run cannot approve it.
    const { approve } = await ctx.section('Approve', () =>
      ctx.waitForInput({
        name: 'approve',
        question: `Publish the ${region} report for ${month}?\n\n${body}`,
        schema: Approval,
        from: { permission: 'reports:approve', excludeStarter: true },
        timeout: '3d',
      }),
    );
    if (!approve) return { status: 'rejected' };

    const file = await ctx.section('Save report', async () =>
      (await ctx.step('save-report', () =>
        ctx.tools.call('save_report', { path: reportPath({ month, region }), body, contentType: 'text/markdown' }),
      )) as FileInfo,
    );
    return { status: 'published', path: file.path };
  }
}
// #endregion workflow
