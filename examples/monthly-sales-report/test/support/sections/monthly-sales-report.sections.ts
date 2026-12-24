import { LlmClient, Workflow } from '@zelkovajs/core';
import type { FileInfo, WorkflowContext } from '@zelkovajs/core';

import type { CustomerTotal } from '../../../src/queries/crm.js';
import type { SupplierReport } from '../../../src/tools/save-supplier-report.tool.js';
import {
  Approval,
  DRAFT_INSTRUCTIONS,
  DRAFT_TOOLS,
  ReportInput,
  SUMMARY_INSTRUCTIONS,
  SUMMARY_TOOLS,
  currentMonth,
  reportPath,
  supplierSection,
} from '../../../src/workflows/monthly-sales-report.workflow.js';
import type { MonthlySalesReportResult } from '../../../src/workflows/monthly-sales-report.workflow.js';
import { sections } from './sections.js';

/** The port of `MonthlySalesReport` to named sections, with the same behaviour. */
// #region workflow
@Workflow({
  name: 'monthly-sales-report-sections',
  description: 'Summarize a month of sales for one region and file the report',
  input: ReportInput,
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  timeout: '2h',
})
export class MonthlySalesReportSections {
  constructor(private readonly llm: LlmClient) {}

  async run(input: ReportInput, ctx: WorkflowContext): Promise<MonthlySalesReportResult> {
    const { region } = input;
    const section = sections(ctx);

    const { month, rows } = await section('Load sales', async () => {
      // A step saves the month, so a replay of the run uses the same month.
      const month = input.month ?? (await ctx.step('month', async () => currentMonth(region, new Date())));
      const rows = (await ctx.step('load-sales', () => ctx.tools.call('sales_by_month', { month, region }))) as CustomerTotal[];
      return { month, rows };
    });

    const supplier = input.supplier
      ? await section('Supplier report', async () =>
          (await ctx.step('supplier-report', () => ctx.tools.call('save_supplier_report', { month }))) as SupplierReport,
        )
      : null;

    const draft = await section('Draft report', () =>
      this.llm.generate('draft-report', {
        model: input.model,
        instructions: input.sendReminders ? DRAFT_INSTRUCTIONS : SUMMARY_INSTRUCTIONS,
        input: { month, region, sales: rows },
        tools: input.sendReminders ? DRAFT_TOOLS : SUMMARY_TOOLS,
      }),
    );
    const body = supplier === null ? draft.text : `${draft.text}\n\n${supplierSection(month, supplier.rows)}`;

    // A report approver answers. The analyst who started the run cannot approve it.
    const { approve } = await section('Approve', () =>
      ctx.waitForInput({
        name: 'approve',
        question: `Publish the ${region} report for ${month}?\n\n${body}`,
        schema: Approval,
        from: { permission: 'reports:approve', excludeStarter: true },
        timeout: '3d',
      }),
    );
    if (!approve) return { status: 'rejected' };

    const file = await section('Save report', async () =>
      (await ctx.step('save-report', () =>
        ctx.tools.call('save_report', { path: reportPath({ month, region }), body, contentType: 'text/markdown' }),
      )) as FileInfo,
    );
    return { status: 'published', path: file.path };
  }
}
// #endregion workflow
