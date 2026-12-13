import { DataContext, DataSource, Operation } from '@zelkovajs/core';
import type { DataAdapterClient, OperationContext } from '@zelkovajs/core';
import type { PostgresWriteResult } from '@zelkovajs/adapter-postgres';

import { CustomerEmail, ReminderRequest, SalesQuery } from '../queries/crm.js';
import type { Customer, CustomerTotal, InvoiceReminder, ReminderRow } from '../queries/crm.js';

/**
 * The CRM data. The context reaches the database only through the `crm-db` adapter.
 * The data is restricted: after a run calls an operation of this context, the run can
 * use only the self-hosted model `private`.
 */
// #region context
@DataContext('crm', { restricted: { models: ['private'] } })
export class CrmContext {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  /** The total of each customer in one region and month, largest first. */
  @Operation({ input: SalesQuery, permissions: ['crm:read'] })
  salesByMonth(input: SalesQuery): Promise<CustomerTotal[]> {
    return this.db.execute<CustomerTotal[]>('salesByMonth', input);
  }

  /** The customer with the email, or `null` if no customer has it. */
  @Operation({ input: CustomerEmail, permissions: ['crm:read'] })
  async customerByEmail(input: CustomerEmail): Promise<Customer | null> {
    const rows = await this.db.execute<Customer[]>('customerByEmail', input);
    return rows[0] ?? null;
  }

  /**
   * Adds an invoice reminder for a mail job outside Zelkova. The row holds the account of
   * the run and the idempotency key of the call, so a retry adds no second row.
   */
  @Operation({ input: ReminderRequest, permissions: ['crm:remind'], effect: 'write' })
  async sendInvoiceReminder(input: ReminderRequest, ctx: OperationContext): Promise<InvoiceReminder> {
    const row: ReminderRow = { ...input, requestedBy: ctx.accountId, idempotencyKey: ctx.idempotencyKey };
    const result = await this.db.execute<PostgresWriteResult>('sendInvoiceReminder', row);
    return result.rows[0] as unknown as InvoiceReminder;
  }
}
// #endregion context
