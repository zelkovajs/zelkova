import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { DataContext, DataSource, LlmClient, Operation, Workflow, ZelkovaError, fromOperation } from '../../src/index.js';
import type { DataAdapterClient, WorkflowContext } from '../../src/index.js';
import type { ModelRequest } from '@zelkovajs/adapter-kit/contracts';

import { createTestingModule, fakeContext, scriptedLlm } from '../../src/testing/index.js';
import type { ScriptedTurn, TestCaller, TestingModule } from '../../src/testing/index.js';

import { InvoiceCustomer } from '../llm/support/model-tools.js';

// SPECS.md, section "Testing module": `TestRun.approve`, `TestRun.decline` and
// `toolCalls` for the tool calls of a model. The documentation website imports the
// regions of this file: docs/site/guides/testing.md.

@DataContext('crm')
class CrmContext {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  @Operation({ input: z.object({ email: z.string() }), permissions: ['crm:read'] })
  customerByEmail(input: { email: string }) {
    return this.db.execute('customerByEmail', input);
  }

  @Operation({ input: z.object({ customerId: z.string(), amount: z.number() }), permissions: ['crm:write'], effect: 'write' })
  sendInvoice(input: { customerId: string; amount: number }) {
    return this.db.execute('sendInvoice', input);
  }
}

const tools = [
  fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
  fromOperation('crm.sendInvoice', { name: 'send_invoice', description: 'Send an invoice to a customer' }),
];

/** The starter of the run approves each action call of the model. */
@Workflow({
  name: 'bill-customer',
  description: 'Asks a model to find a customer and to send an invoice.',
  input: z.object({ email: z.string() }),
  version: 1,
  permissions: ['billing:run'],
})
class BillCustomer {
  constructor(private readonly llm: LlmClient) {}

  async run(input: { email: string }) {
    const result = await this.llm.generate('invoice', {
      instructions: 'Find the customer. Then send the invoice of this month to the customer.',
      input,
      tools: ['lookup_customer', 'send_invoice'],
    });
    return { text: result.text };
  }
}

/** A wait whose answer is not `{ approve: boolean }`. */
@Workflow({ name: 'ask-amount', description: 'Asks for an amount.', input: z.object({}), version: 1, permissions: ['billing:run'] })
class AskAmount {
  async run(_input: unknown, ctx: WorkflowContext) {
    return ctx.waitForInput({ question: 'Which amount?', schema: z.number() });
  }
}

const lookup: ScriptedTurn = { toolCalls: [{ name: 'lookup_customer', input: { email: 'acme@example.com' } }] };
const invoice: ScriptedTurn = { toolCalls: [{ name: 'send_invoice', input: { customerId: 'c1', amount: 120 } }] };

let t: TestingModule | undefined;
let invoices: unknown[] = [];

afterEach(async () => {
  await t?.close();
  t = undefined;
  invoices = [];
});

async function testing(turns: readonly ScriptedTurn[]): Promise<TestingModule> {
  // #region testing-module
  t = await createTestingModule({
    workflows: [BillCustomer, InvoiceCustomer, AskAmount],
    tools,
    contexts: {
      crm: fakeContext(CrmContext, {
        customerByEmail: async (input: { email: string }) => ({ id: 'c1', email: input.email }),
        sendInvoice: async (input: { customerId: string; amount: number }) => (invoices.push(input), { sent: true }),
      }),
    },
    llm: scriptedLlm(turns),
  });
  // #endregion testing-module
  return t;
}

/** The tool results of the last message of a model request. */
function toolResults(request: ModelRequest): unknown[] {
  return request.messages.at(-1)!.content.map((part) => (part.type === 'tool_result' ? JSON.parse(part.content) : undefined));
}

describe('TestRun.approve and TestRun.decline', () => {
  it('approves a model call to send_invoice as the starter, and toolCalls shows each call of the model', async () => {
    // #region approve
    const t = await testing([lookup, invoice, { text: 'Sent.' }]);

    const run = await t.start('bill-customer', { email: 'acme@example.com' });
    expect(run.status).toBe('waiting');
    expect(run.wait?.name).toBe('invoice/tool-2-1/approval');

    await run.approve();
    expect(run.result).toEqual({ text: 'Sent.' });
    expect(t.toolCalls(run)).toEqual([
      { tool: 'lookup_customer', input: { email: 'acme@example.com' }, byModel: true, outcome: 'ok' },
      { tool: 'send_invoice', input: { customerId: 'c1', amount: 120 }, byModel: true, outcome: 'ok' },
    ]);
    // #endregion approve
    expect(invoices).toEqual([{ customerId: 'c1', amount: 120 }]);
  });

  it('declines with a note: the model receives approval_refused, the tool does not run, and the run continues', async () => {
    // #region decline
    const t = await testing([lookup, invoice, { text: 'I did not send it.' }]);

    const run = await t.start('bill-customer', { email: 'acme@example.com' });
    await run.decline('The amount is wrong.');

    expect(run.result).toEqual({ text: 'I did not send it.' });
    expect(t.toolCalls(run).at(-1)).toEqual({
      tool: 'send_invoice',
      input: { customerId: 'c1', amount: 120 },
      byModel: true,
      outcome: 'approval_refused',
    });
    // #endregion decline
    expect(invoices).toEqual([]);
    expect(toolResults(t.modelCalls(run)[2]!.request)).toEqual([{ error: { code: 'approval_refused', message: 'The amount is wrong.' } }]);
  });

  it('Testing acceptance 6: an OAuth client cannot approve, and the run still waits', async () => {
    const t = await testing([lookup, invoice, { text: 'Sent.' }]);
    const run = await t.start('bill-customer', { email: 'acme@example.com' });
    expect(run.status).toBe('waiting');

    const refused = await run.approve({ as: { permissions: [], via: 'grant' } }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ZelkovaError);
    expect((refused as ZelkovaError).code).toBe('permission_denied');
    expect((refused as ZelkovaError).message).toContain('invoice/tool-2-1/approval');
    expect(run.status).toBe('waiting');
    expect(invoices).toEqual([]);
  });

  it('refuses an OAuth client and a service credential that hold the permission of approval.from', async () => {
    const t = await testing([lookup, invoice, { text: 'Sent.' }]);
    const run = await t.start('invoice-customer', { email: 'acme@example.com' });

    for (const via of ['grant', 'service-credentials'] as const) {
      const refused = await run.approve({ as: { permissions: ['invoices:approve'], via } }).catch((error: unknown) => error);
      expect((refused as ZelkovaError).code).toBe('permission_denied');
    }
    expect(run.status).toBe('waiting');
  });

  it('refuses the starter when approval.from names a permission, and accepts a person who holds it', async () => {
    // #region approve-as
    const t = await testing([lookup, invoice, { text: 'Sent.' }]);
    const alice: TestCaller = { name: 'alice', permissions: ['billing:run', 'model:default', 'crm:read', 'crm:write'] };
    const bob: TestCaller = { name: 'bob', permissions: ['invoices:approve'] };

    const run = await t.start('invoice-customer', { email: 'acme@example.com' }, { as: alice });
    // invoice-customer takes its approvals from invoices:approve, and Alice does not hold it.
    await expect(run.approve()).rejects.toMatchObject({ code: 'permission_denied' });

    await run.approve({ as: bob });
    expect(run.result).toEqual({ text: 'Sent.', stopReason: 'end' });
    // #endregion approve-as
  });

  it('throws conflict for a run that has no open wait', async () => {
    const t = await testing([{ text: 'Nothing to do.' }]);
    const run = await t.start('bill-customer', { email: 'acme@example.com' });
    expect(run.status).toBe('succeeded');

    const refused = await run.approve().catch((error: unknown) => error);
    expect((refused as ZelkovaError).code).toBe('conflict');
    expect((refused as ZelkovaError).message).toContain('has no open approval wait');
    await expect(run.decline()).rejects.toMatchObject({ code: 'conflict' });
  });

  it('throws conflict for an open wait that is not an approval, and answer still works', async () => {
    const t = await testing([]);
    const run = await t.start('ask-amount', {});
    expect(run.status).toBe('waiting');

    await expect(run.approve()).rejects.toMatchObject({ code: 'conflict' });
    await run.answer(7);
    expect(run.result).toBe(7);
  });

  it('records a refused check of a model call with its error code and byModel', async () => {
    // The starter does not hold crm:write, so the check of send_invoice fails before a wait.
    const t = await testing([invoice, { text: 'I may not send it.' }]);
    const run = await t.start('bill-customer', { email: 'acme@example.com' }, { as: { permissions: ['billing:run', 'model:default'] } });

    expect(run.status).toBe('succeeded');
    expect(t.toolCalls(run)).toEqual([
      { tool: 'send_invoice', input: { customerId: 'c1', amount: 120 }, byModel: true, outcome: 'permission_denied' },
    ]);
  });

  it('records each call once after a restart during the approval wait', async () => {
    const t = await testing([lookup, invoice, { text: 'Sent.' }]);
    const run = await t.start('bill-customer', { email: 'acme@example.com' });
    await run.restart();
    expect(run.wait?.name).toBe('invoice/tool-2-1/approval');

    await run.approve();
    expect(run.status).toBe('succeeded');
    expect(t.toolCalls(run).map((call) => [call.tool, call.outcome])).toEqual([
      ['lookup_customer', 'ok'],
      ['send_invoice', 'ok'],
    ]);
  });
});
