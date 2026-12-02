import { fromOperation } from '@zelkovajs/core';

/** The tool registry. A workflow reaches data only through the tools in this list. */
export const tools = [
  fromOperation('crm.salesByMonth', {
    name: 'sales_by_month',
    description: 'Sales for one region and month',
  }),
  // `reports.put` is a write operation, so `save_report` is an action tool. A second
  // put of the same path replaces the file, so the tool is safe to repeat.
  fromOperation('reports.put', {
    name: 'save_report',
    description: 'Save a file in the reports location',
  }),
  fromOperation('reports.get', {
    name: 'read_report',
    description: 'Read a file in the reports location',
  }),
];
