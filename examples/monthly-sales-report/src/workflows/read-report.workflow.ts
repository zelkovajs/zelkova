import { Workflow } from '@zelkovajs/core';
import type { FileObject, WorkflowContext } from '@zelkovajs/core';

import { SalesQuery } from '../queries/crm.js';
import { reportPath } from './monthly-sales-report.workflow.js';

/** The result of a run: the saved report of one region and month, or `null` for a missing file. */
export interface ReadReportResult {
  path: string;
  body: string | null;
}

/**
 * Reads a saved report back through the `reports` context. The storage adapter reads
 * the file, so a run of this workflow checks the read path of the adapter.
 */
// #region workflow
@Workflow({
  name: 'read-report',
  description: 'Read the saved report of one region and month',
  input: SalesQuery,
  version: 1,
  permissions: ['reports:read'],
})
export class ReadReport {
  async run(input: SalesQuery, ctx: WorkflowContext): Promise<ReadReportResult> {
    const path = reportPath(input);
    const body = await ctx.step('read-report', async () => {
      const file = (await ctx.tools.call('read_report', { path })) as FileObject | null;
      return file === null ? null : new TextDecoder().decode(file.body);
    });
    return { path, body };
  }
}
// #endregion workflow
