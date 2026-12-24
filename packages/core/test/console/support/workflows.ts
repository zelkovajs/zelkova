import { z } from 'zod';

import { Workflow } from '../../../src/runtime/index.js';
import type { WorkflowContext } from '../../../src/runtime/index.js';

/** The permission that answers the approval waits of the console tests. The role `approver` grants it. */
export const APPROVE_PERMISSION = 'reports:approve';

// The console tests open an approval wait on a run of this workflow. So the workflow
// declares the permission of that wait. Its name and its input are the same as in the
// server tests.
@Workflow({
  name: 'monthly-sales-report',
  description: 'Drafts the sales report.',
  input: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }),
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: [APPROVE_PERMISSION],
})
export class MonthlySalesReport {
  // No console test executes this function. The workflow page shows its sections.
  async run(input: { month: string }, ctx: WorkflowContext): Promise<unknown> {
    const rows = await ctx.section('Load sales', async () => [input.month]);
    if (rows.length > 100) await ctx.section('Summarize <b>rows</b>', async () => null);
    for (;;) {
      await ctx.section('Draft report', async () => null);
      const approved = await ctx.section('Approve', async () => true);
      if (approved) break;
    }
    if (input.month < '2026-01') return null;
    return ctx.section('Save report', async () => null);
  }
}

// A second workflow of the console tests only. Its input has a list of strings and a
// multi-select enum, so its form shows the array field and the checkbox group.
// `uniqueItems` makes the enum list a multi-select for react-jsonschema-form.
const input = z.object({
  recipients: z.array(z.string().min(1)).min(1).meta({ title: 'Recipients' }),
  sections: z
    .array(z.enum(['sales', 'support', 'hiring']))
    .min(1)
    .meta({ title: 'Sections', uniqueItems: true }),
});

@Workflow({ name: 'team-digest', description: 'Sends the team digest.', input, version: 1, permissions: ['reports:run'] })
export class TeamDigest {
  async run(): Promise<unknown> {
    return null;
  }
}
