import { LlmClient } from '@zelkovajs/core';
import type { FileInfo } from '@zelkovajs/core';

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
import { NodeWorkflow, exit } from './nodes.js';
import type { NodeContext } from './nodes.js';

/** The port of `MonthlySalesReport` to nodes, with the same behaviour. */
// #region workflow
type Ctx = NodeContext<ReportInput>;
interface Sales {
  month: string;
  rows: CustomerTotal[];
}
interface SalesAndSupplier extends Sales {
  supplier: SupplierReport | null;
}
interface Draft {
  month: string;
  body: string;
}

@NodeWorkflow<MonthlySalesReportNodes, typeof ReportInput, MonthlySalesReportResult>({
  name: 'monthly-sales-report-nodes',
  description: 'Summarize a month of sales for one region and file the report',
  input: ReportInput,
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  timeout: '2h',
  flow: {
    start: 'loadSales',
    loadSales: { withSupplier: 'supplierReport', salesOnly: 'draft' },
    supplierReport: 'draft',
    draft: 'approve',
    approve: { approved: 'save', rejected: 'end' },
    save: 'end',
  },
})
export class MonthlySalesReportNodes {
  declare run: () => Promise<unknown>;

  constructor(private readonly llm: LlmClient) {}

  async loadSales(input: ReportInput, ctx: Ctx) {
    const { region } = input;
    // A step saves the month, so a replay of the run uses the same month.
    const month = input.month ?? (await ctx.step('month', async () => currentMonth(region, new Date())));
    const rows = (await ctx.step('load-sales', () => ctx.tools.call('sales_by_month', { month, region }))) as CustomerTotal[];
    return input.supplier ? exit('withSupplier', { month, rows }) : exit('salesOnly', { month, rows, supplier: null });
  }

  async supplierReport({ month, rows }: Sales, ctx: Ctx) {
    const supplier = (await ctx.step('supplier-report', () => ctx.tools.call('save_supplier_report', { month }))) as SupplierReport;
    return { month, rows, supplier };
  }

  async draft({ month, rows, supplier }: SalesAndSupplier, ctx: Ctx) {
    const { region, model, sendReminders } = ctx.input;
    const draft = await this.llm.generate(ctx.scoped('draft-report'), {
      model,
      instructions: sendReminders ? DRAFT_INSTRUCTIONS : SUMMARY_INSTRUCTIONS,
      input: { month, region, sales: rows },
      tools: sendReminders ? DRAFT_TOOLS : SUMMARY_TOOLS,
    });
    return { month, body: supplier === null ? draft.text : `${draft.text}\n\n${supplierSection(month, supplier.rows)}` };
  }

  async approve({ month, body }: Draft, ctx: Ctx) {
    // A report approver answers. The analyst who started the run cannot approve it.
    const { approve } = await ctx.waitForInput({
      name: 'approve',
      question: `Publish the ${ctx.input.region} report for ${month}?\n\n${body}`,
      schema: Approval,
      from: { permission: 'reports:approve', excludeStarter: true },
      timeout: '3d',
    });
    return approve ? exit('approved', { month, body }) : exit('rejected', { status: 'rejected' as const });
  }

  async save({ month, body }: Draft, ctx: Ctx) {
    const file = (await ctx.step('save-report', () =>
      ctx.tools.call('save_report', { path: reportPath({ month, region: ctx.input.region }), body, contentType: 'text/markdown' }),
    )) as FileInfo;
    return { status: 'published' as const, path: file.path };
  }
}
// #endregion workflow
