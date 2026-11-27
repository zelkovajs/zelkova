import { fromOperation } from '@zelkovajs/core';

/** The tool registry. A workflow reaches data only through the tools in this list. */
export const tools = [
  fromOperation('crm.salesByMonth', {
    name: 'sales_by_month',
    description: 'Sales for one region and month',
  }),
];
