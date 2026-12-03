import { z } from 'zod';

import { LlmClient } from '../../../src/llm/index.js';
import { Workflow } from '../../../src/runtime/index.js';

// The documentation website imports the regions of this file: docs/site/guides/model-tools.md.
// The tests in ../tool-loop.test.ts run each workflow.

// #region offer-tools
@Workflow({
  name: 'invoice-customer',
  description: 'Asks a model to find a customer and to send an invoice.',
  input: z.object({ email: z.string() }),
  version: 1,
  permissions: ['billing:run'],
  // The permission of the approvers. A role can grant only a declared permission.
  answerPermissions: ['invoices:approve'],
})
export class InvoiceCustomer {
  constructor(private readonly llm: LlmClient) {}

  async run(input: { email: string }) {
    const result = await this.llm.generate('invoice', {
      instructions: 'Find the customer. Then send the invoice of this month to the customer.',
      input,
      tools: ['lookup_customer', 'send_invoice'],
      approval: { from: { permission: 'invoices:approve' } },
      maxTurns: 5,
    });
    return { text: result.text, stopReason: result.stopReason };
  }
}
// #endregion offer-tools

// #region auto-approve
@Workflow({
  name: 'invoice-customer-now',
  description: 'The same, but the model sends the invoice without an approval.',
  input: z.object({ email: z.string() }),
  version: 1,
  permissions: ['billing:run'],
  autoApprove: ['send_invoice'],
})
export class InvoiceCustomerNow {
  constructor(private readonly llm: LlmClient) {}

  async run(input: { email: string }) {
    const result = await this.llm.generate('invoice', {
      instructions: 'Find the customer. Then send the invoice of this month to the customer.',
      input,
      tools: ['lookup_customer', 'send_invoice'],
    });
    return { text: result.text, stopReason: result.stopReason };
  }
}
// #endregion auto-approve
