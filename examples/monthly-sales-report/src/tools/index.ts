import { fromOperation } from '@zelkovajs/core';

/** The tool registry. A workflow reaches data only through the tools in this list. */
export const tools = [
  fromOperation('crm.salesByMonth', {
    name: 'sales_by_month',
    description: 'Sales for one region and month',
  }),
  // A read tool. The model calls it without an approval.
  fromOperation('crm.customerByEmail', {
    name: 'lookup_customer',
    description: 'Find a customer by email. The result shows the overdue invoice of the customer, if one exists.',
  }),
  // `crm.sendInvoiceReminder` is a write operation, so this is an action tool. A person
  // approves each call of a model. The operation keys the row by the idempotency key
  // of the call, so a repeat adds no second reminder.
  fromOperation('crm.sendInvoiceReminder', {
    name: 'send_invoice_reminder',
    description: 'Send a reminder to a customer about an overdue invoice',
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
