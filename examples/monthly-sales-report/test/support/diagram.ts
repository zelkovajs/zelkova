import { expect } from 'vitest';

import { workflowDiagram } from '../../../../packages/core/src/runtime/workflow-diagram.js';
import { MonthlySalesReport } from '../../src/workflows/monthly-sales-report.workflow.js';

/** Checks that the sections of an ended run follow the arrows of the workflow diagram. */
export function expectDiagramPath(run: { readonly sections: readonly { readonly name: string }[] }): void {
  const { sections, arrows } = workflowDiagram(MonthlySalesReport.prototype.run).diagram!;
  const path = [0, ...run.sections.map(({ name }) => sections.indexOf(name) + 1), sections.length + 1];
  for (const [index, to] of path.slice(1).entries()) expect(arrows).toContainEqual(expect.objectContaining({ from: path[index], to }));
}
