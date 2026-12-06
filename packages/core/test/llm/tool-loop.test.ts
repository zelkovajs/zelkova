import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { DataContext, DataSource, LlmClient, Operation, Workflow, ZelkovaError, fromOperation } from '../../src/index.js';
import type { DataAdapterClient, GenerateRequest } from '../../src/index.js';
import type { ContentPart, ModelAdapter, ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';

import { createTestingModule, fakeContext, scriptedLlm } from '../../src/testing/index.js';
import type { ScriptedTurn, TestRun, TestingModule } from '../../src/testing/index.js';

import { InvoiceCustomer, InvoiceCustomerNow } from './support/model-tools.js';

// SPECS.md, section "LLM provider", part "4. Behavior" (The tool loop), and section
// "Tools, data contexts, and adapters", part "4. Behavior" (A model calls a tool). Each
// test uses a scripted model. No test calls the API of a model vendor.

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

const TOOLS = [
  fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
  fromOperation('crm.sendInvoice', { name: 'send_invoice', description: 'Send an invoice to a customer' }),
];

/** The request of each model call of the test. The workflows read it. */
let request: Omit<GenerateRequest, 'instructions' | 'input'> = {};

const WORKFLOW = { input: z.object({}), version: 1, permissions: ['reports:run' as const], answerPermissions: ['invoices:approve' as const] };

@Workflow({ name: 'billing', description: 'Asks a model to bill a customer.', ...WORKFLOW })
class Billing {
  constructor(private readonly llm: LlmClient) {}

  run(): Promise<unknown> {
    return this.llm.generate('bill', { instructions: 'Bill the customer.', input: 'acme@example.com', ...request });
  }
}

@Workflow({ name: 'auto-billing', description: 'The same, with send_invoice in autoApprove.', ...WORKFLOW, autoApprove: ['send_invoice'] })
class AutoBilling {
  constructor(private readonly llm: LlmClient) {}

  run(): Promise<unknown> {
    return this.llm.generate('bill', { instructions: 'Bill the customer.', input: 'acme@example.com', ...request });
  }
}

const modules: TestingModule[] = [];
let lookups = 0;
let invoices: unknown[] = [];

afterEach(async () => {
  for (const made of modules.splice(0)) await made.close();
  request = {};
  lookups = 0;
  invoices = [];
});

async function testing(llm: ModelAdapter): Promise<TestingModule> {
  const made = await createTestingModule({
    workflows: [Billing, AutoBilling, InvoiceCustomer, InvoiceCustomerNow],
    tools: TOOLS,
    contexts: {
      crm: fakeContext(CrmContext, {
        customerByEmail: async (input: { email: string }) => ((lookups += 1), { id: 'c1', email: input.email }),
        sendInvoice: async (input: { customerId: string; amount: number }) => (invoices.push(input), { sent: true }),
      }),
    },
    llm,
  });
  modules.push(made);
  return made;
}

/** The tool results that the model received in a call: callId, content as JSON, isError. */
function results(call: { request: ModelRequest }): Array<{ callId: string; content: unknown; isError: boolean }> {
  const last = call.request.messages.at(-1)!;
  expect(last.role).toBe('tool');
  return last.content.map((part) => {
    if (part.type !== 'tool_result') throw new Error('A tool message holds only tool results.');
    return { callId: part.callId, content: JSON.parse(part.content) as unknown, isError: part.isError };
  });
}

async function stepNames(t: TestingModule, run: TestRun): Promise<string[]> {
  const entries = await t.logs({ kind: ['step'], run });
  return entries.filter((entry) => entry.outcome === 'ok').map((entry) => entry.name!);
}

const lookup: ScriptedTurn = { toolCalls: [{ name: 'lookup_customer', input: { email: 'acme@example.com' } }] };
const invoice: ScriptedTurn = { toolCalls: [{ name: 'send_invoice', input: { customerId: 'c1', amount: 120 } }] };

describe('the tool loop', () => {
  it('LLM acceptance 7: saves three turns and two tool calls as sub-steps, and a read tool needs no approval', async () => {
    const t = await testing(scriptedLlm([lookup, lookup, { text: 'Acme is c1.' }]));
    request = { tools: ['lookup_customer'] };

    const run = await t.start('billing', {});

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ text: 'Acme is c1.', turns: 3, stopReason: 'end' });
    expect(lookups).toBe(2);
    expect(await stepNames(t, run)).toEqual([
      'bill/turn-1',
      'bill/tool-1-1/check',
      'bill/tool-1-1',
      'bill/turn-2',
      'bill/tool-2-1/check',
      'bill/tool-2-1',
      'bill/turn-3',
    ]);
    const calls = t.modelCalls(run);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.request.tools).toEqual([
      { name: 'lookup_customer', description: 'Find a customer by email address', inputSchema: expect.any(Object) as object },
    ]);
    expect(results(calls[1]!)).toEqual([{ callId: 'call_1_1', content: { id: 'c1', email: 'acme@example.com' }, isError: false }]);
    const entries = await t.logs({ kind: ['tool.call'], run });
    expect(entries.map((entry) => [entry.name, entry.outcome, entry.meta?.model, entry.meta?.effect])).toEqual([
      ['lookup_customer', 'ok', true, 'read'],
      ['lookup_customer', 'ok', true, 'read'],
    ]);
  });

  it('Tools acceptance 5: an action tool waits for a person, runs after the approval, and logs the approver', async () => {
    const t = await testing(scriptedLlm([invoice, { text: 'Sent.' }]));
    request = { tools: ['lookup_customer', 'send_invoice'], approval: { from: { permission: 'invoices:approve' } } };

    const run = await t.start('billing', {});

    expect(run.status).toBe('waiting');
    expect(run.wait).toMatchObject({ name: 'bill/tool-1-1/approval' });
    expect(run.wait?.question).toContain('`send_invoice`');
    expect(invoices).toEqual([]);

    const approver = { permissions: ['invoices:approve' as const], name: 'bob' };
    await run.answer({ approve: true }, { as: approver });

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ text: 'Sent.', turns: 2 });
    expect(invoices).toEqual([{ customerId: 'c1', amount: 120 }]);
    expect(results(t.modelCalls(run)[1]!)).toEqual([{ callId: 'call_1_1', content: { sent: true }, isError: false }]);

    const answered = (await t.logs({ kind: ['wait'], run })).find((entry) => entry.meta?.event === 'answered');
    const [call] = await t.logs({ kind: ['tool.call'], run });
    expect(call).toMatchObject({ name: 'send_invoice', outcome: 'ok', meta: { model: true, effect: 'action' } });
    expect(call!.meta?.approver).toBe(answered!.meta?.answeredBy);
    expect(call!.meta?.approver).not.toBe(call!.accountId);
  });

  it('Access acceptance 16: an OAuth client cannot answer the approval of a model, and a person can', async () => {
    const t = await testing(scriptedLlm([invoice, { text: 'Sent.' }]));
    request = { tools: ['send_invoice'] };

    const run = await t.start('billing', {});
    expect(run.status).toBe('waiting');
    const starter = run.wait!;
    expect(starter.mayAnswer).toBe(true);

    const refused = await run.answer({ approve: true }, { as: { permissions: ['reports:run'], via: 'grant' } }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ZelkovaError);
    expect((refused as ZelkovaError).code).toBe('permission_denied');
    expect(run.status).toBe('waiting');
    expect(invoices).toEqual([]);

    // The default caller is the starter, through a session.
    await run.answer({ approve: true });
    expect(run.status).toBe('succeeded');
    expect(invoices).toHaveLength(1);
  });

  it('Tools acceptance 6: a decline goes back to the model as approval_refused with the note, and the run continues', async () => {
    const t = await testing(scriptedLlm([invoice, invoice, { text: 'I did not send it.' }]));
    request = { tools: ['send_invoice'] };

    const run = await t.start('billing', {});
    await run.answer({ approve: false, note: 'The amount is wrong.' });
    expect(run.wait?.name).toBe('bill/tool-2-1/approval');
    await run.answer({ approve: false });

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ text: 'I did not send it.', turns: 3 });
    expect(invoices).toEqual([]);
    const calls = t.modelCalls(run);
    expect(results(calls[1]!)).toEqual([
      { callId: 'call_1_1', content: { error: { code: 'approval_refused', message: 'The amount is wrong.' } }, isError: true },
    ]);
    expect(results(calls[2]!)[0]!.content).toMatchObject({ error: { code: 'approval_refused' } });
    expect(await t.logs({ kind: ['tool.call'], run })).toEqual([]);
  });

  it('refuses a note longer than 500 characters', async () => {
    const t = await testing(scriptedLlm([invoice, { text: 'unused' }]));
    request = { tools: ['send_invoice'] };

    const run = await t.start('billing', {});
    const refused = await run.answer({ approve: false, note: 'x'.repeat(501) }).catch((error: unknown) => error);

    expect((refused as ZelkovaError).code).toBe('invalid_input');
    expect(run.status).toBe('waiting');
  });

  it('Tools acceptance 7: an action tool in autoApprove runs without a wait', async () => {
    const t = await testing(scriptedLlm([invoice, { text: 'Sent.' }]));
    request = { tools: ['send_invoice'] };

    const run = await t.start('auto-billing', {});

    expect(run.status).toBe('succeeded');
    expect(invoices).toHaveLength(1);
    expect(await t.logs({ kind: ['wait'], run })).toEqual([]);
    const [call] = await t.logs({ kind: ['tool.call'], run });
    expect(call!.meta?.approver).toBeUndefined();
  });

  it('ends with max_turns after maxTurns turns, and the tool calls of the last turn do not run', async () => {
    const t = await testing(scriptedLlm([lookup, lookup]));
    request = { tools: ['lookup_customer'], maxTurns: 2 };

    const run = await t.start('billing', {});

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ turns: 2, stopReason: 'max_turns' });
    expect(lookups).toBe(1);
  });

  it('gives invalid_input to a model that asks for a tool that nobody offered, and the loop continues', async () => {
    const t = await testing(scriptedLlm([invoice, { text: 'I cannot send it.' }]));
    request = { tools: ['lookup_customer'] };

    const run = await t.start('billing', {});

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ text: 'I cannot send it.', turns: 2 });
    expect(invoices).toEqual([]);
    const [result] = results(t.modelCalls(run)[1]!);
    expect(result).toMatchObject({ isError: true, content: { error: { code: 'invalid_input' } } });
  });

  it('check 7: refuses tools for a model without tool support with invalid_input, before the model call', async () => {
    const adapter = scriptedLlm([{ text: 'unused' }]);
    const t = await testing({ ...adapter, capabilities: { ...adapter.capabilities, tools: false }, complete: adapter.complete.bind(adapter) });
    request = { tools: ['lookup_customer'] };

    const run = await t.start('billing', {});

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('invalid_input');
    expect(t.modelCalls(run)).toEqual([]);
  });

  it('refuses a tool name that the registry does not have with invalid_input', async () => {
    const t = await testing(scriptedLlm([{ text: 'unused' }]));
    request = { tools: ['delete_everything'] };

    const run = await t.start('billing', {});

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('invalid_input');
    expect(t.modelCalls(run)).toEqual([]);
  });
});

describe('the workflows of the guide', () => {
  it('invoice-customer waits for an account with invoices:approve, and invoice-customer-now does not wait', async () => {
    const t = await testing(scriptedLlm([lookup, invoice, { text: 'Sent.' }, lookup, invoice, { text: 'Sent now.' }]));

    // The starter does not hold invoices:approve, so the starter cannot approve.
    const starter = { permissions: ['billing:run', 'model:default', 'crm:read', 'crm:write'] as const, name: 'alice' };
    const run = await t.start('invoice-customer', { email: 'acme@example.com' }, { as: { ...starter, permissions: [...starter.permissions] } });
    expect(run.status).toBe('waiting');
    const refused = await run.answer({ approve: true }).catch((error: unknown) => error);
    expect((refused as ZelkovaError).code).toBe('permission_denied');
    await run.answer({ approve: true }, { as: { permissions: ['invoices:approve'] } });
    expect(run.result).toEqual({ text: 'Sent.', stopReason: 'end' });

    const now = await t.start('invoice-customer-now', { email: 'acme@example.com' });
    expect(now.result).toEqual({ text: 'Sent now.', stopReason: 'end' });
    expect(invoices).toHaveLength(2);
  });
});

describe('a restart in the tool loop', () => {
  it('LLM acceptance 8 and Tools acceptance 8: replays the saved turns and a vendor part, and asks the model only for later turns', async () => {
    const vendor: ContentPart = { type: 'vendor', vendor: 'scripted', data: { type: 'thinking', thinking: 'Send it.', signature: 'sig' } };
    const replies: ModelResponse[] = [
      { content: [{ type: 'tool_call', id: 'call_1', name: 'lookup_customer', input: { email: 'acme@example.com' } }], stopReason: 'tool_calls', usage: { inputTokens: 1, outputTokens: 1 } },
      { content: [vendor, { type: 'tool_call', id: 'call_2', name: 'send_invoice', input: { customerId: 'c1', amount: 120 } }], stopReason: 'tool_calls', usage: { inputTokens: 1, outputTokens: 1 } },
      { content: [{ type: 'text', text: 'Sent.' }], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } },
    ];
    let calls = 0;
    const adapter: ModelAdapter = {
      capabilities: { tools: true, structuredOutput: false, contextTokens: 100_000 },
      async open() {},
      async close() {},
      async complete(): Promise<ModelResponse> {
        const reply = replies[calls];
        calls += 1;
        if (reply === undefined) throw new ZelkovaError('internal', 'The script has no more replies.');
        return structuredClone(reply);
      },
    };
    const t = await testing(adapter);
    request = { tools: ['lookup_customer', 'send_invoice'] };

    const run = await t.start('billing', {});
    expect(run.status).toBe('waiting');
    expect(run.wait?.name).toBe('bill/tool-2-1/approval');
    expect(calls).toBe(2);

    await run.restart();
    expect(run.status).toBe('waiting');
    expect(calls).toBe(2);

    await run.answer({ approve: true });

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ text: 'Sent.', turns: 3 });
    // The model answered turns 1 and 2 once. The restart and the answer replayed them from the saved sub-steps.
    expect(calls).toBe(3);
    expect(lookups).toBe(1);
    expect(invoices).toEqual([{ customerId: 'c1', amount: 120 }]);
    const last = t.modelCalls(run).at(-1)!.request;
    expect(last.messages[3]).toEqual({ role: 'assistant', content: replies[1]!.content });
    expect(results({ request: last })).toEqual([{ callId: 'call_2', content: { sent: true }, isError: false }]);
  });
});
