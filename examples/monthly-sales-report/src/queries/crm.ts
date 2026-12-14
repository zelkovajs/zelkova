import { z } from 'zod';

import type { PostgresOperations } from '@zelkovajs/adapter-postgres';

/** The month of a report, for example `2026-11`. */
export const Month = z.string().regex(/^\d{4}-\d{2}$/);
export const Region = z.enum(['kr', 'us', 'eu']);

/** The input of the `salesByMonth` operation, of the `sales_by_month` tool and of the workflow. */
export const SalesQuery = z.object({ month: Month, region: Region });
export type SalesQuery = z.infer<typeof SalesQuery>;

/**
 * One row of `salesByMonth`: the total of one customer in the month, and the email of
 * the customer. The email is `null` for a customer that the customers table does not hold.
 */
export interface CustomerTotal {
  customer: string;
  total: number;
  email: string | null;
}

/** The input of the `customerByEmail` operation and of the `lookup_customer` tool. */
export const CustomerEmail = z.object({ email: z.email() });
export type CustomerEmail = z.infer<typeof CustomerEmail>;

/** A customer, with the overdue invoice of the customer, if one exists. */
export interface Customer {
  id: number;
  name: string;
  email: string;
  region: string;
  overdueInvoice: string | null;
  overdueAmount: number | null;
}

/** The input of the `sendInvoiceReminder` operation and of the `send_invoice_reminder` tool. */
export const ReminderRequest = z.object({
  customerId: z.number().int().positive().describe('The id of the customer, from lookup_customer'),
  invoice: z.string().min(1).max(64).describe('The number of the overdue invoice'),
  message: z.string().min(1).max(2_000).describe('The text of the reminder to the customer'),
});
export type ReminderRequest = z.infer<typeof ReminderRequest>;

/** The row that `sendInvoiceReminder` adds. The operation adds the account and the idempotency key of the call. */
export const ReminderRow = ReminderRequest.extend({ requestedBy: z.string(), idempotencyKey: z.string() });
export type ReminderRow = z.infer<typeof ReminderRow>;

/** A reminder that the `invoice_reminders` table holds. */
export interface InvoiceReminder {
  id: number;
  customerId: number;
  invoice: string;
  createdAt: string;
}

// #region queries
/**
 * The named, reviewed SQL statements of the `crm-db` adapter. The adapter runs only
 * these statements, so a workflow or a model cannot send SQL of its own.
 */
export const crmQueries = {
  salesByMonth: {
    sql: `select s.customer, sum(s.amount)::float8 as total, c.email
            from sales s
            left join customers c on c.name = s.customer
           where s.region = :region and to_char(s.sold_on, 'YYYY-MM') = :month
           group by s.customer, c.email
           order by total desc, s.customer`,
    input: SalesQuery,
    effect: 'read',
  },
  customerByEmail: {
    sql: `select id, name, email, region, overdue_invoice as "overdueInvoice",
                 overdue_amount::float8 as "overdueAmount"
            from customers
           where email = :email`,
    input: CustomerEmail,
    effect: 'read',
  },
  // A second call with the same idempotency key adds no row. It returns the first row.
  sendInvoiceReminder: {
    sql: `insert into invoice_reminders (customer_id, invoice, message, requested_by, idempotency_key)
          values (:customerId, :invoice, :message, :requestedBy, :idempotencyKey)
          on conflict (idempotency_key) do update set idempotency_key = excluded.idempotency_key
          returning id, customer_id as "customerId", invoice, created_at::text as "createdAt"`,
    input: ReminderRow,
    effect: 'write',
  },
} satisfies PostgresOperations;
// #endregion queries
