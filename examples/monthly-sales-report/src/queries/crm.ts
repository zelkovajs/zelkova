import { z } from 'zod';

import type { PostgresOperations } from '@zelkovajs/adapter-postgres';

/** The month of a report, for example `2026-11`. */
export const Month = z.string().regex(/^\d{4}-\d{2}$/);
export const Region = z.enum(['kr', 'us', 'eu']);

/** The input of the `salesByMonth` operation, of the `sales_by_month` tool and of the workflow. */
export const SalesQuery = z.object({ month: Month, region: Region });
export type SalesQuery = z.infer<typeof SalesQuery>;

/** One row of `salesByMonth`: the total of one customer in the month. */
export interface CustomerTotal {
  customer: string;
  total: number;
}

/**
 * The named, reviewed SQL statements of the `crm-db` adapter. The adapter runs only
 * these statements, so a workflow or a model cannot send SQL of its own.
 */
export const crmQueries = {
  salesByMonth: {
    sql: `select customer, sum(amount)::float8 as total
            from sales
           where region = :region and to_char(sold_on, 'YYYY-MM') = :month
           group by customer
           order by total desc, customer`,
    input: SalesQuery,
    effect: 'read',
  },
} satisfies PostgresOperations;
