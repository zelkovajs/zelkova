import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';
import { Workflow } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';
import { fromOperation } from '../../src/tools/index.js';
import type { ModelToolSet, ToolDefinition } from '../../src/tools/index.js';
import { approvalQuestion } from '../../src/tools/tools.js';

import { CrmContext, contractOperations, crmOperations, fakeAdapter, fakeSystem, unavailable } from './support/fixtures.js';
import type { FakeSystem } from './support/fixtures.js';
import { newHarness, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

// SPECS.md, section "Tools, data contexts, and adapters", part "4. Behavior": a model
// calls a tool. The tool loop and the approval wait are not here. The LLM provider
// builds them on `check` and `run`.

type Script = (ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({ name: 'scripted', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Scripted {
  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx);
  }
}

@Workflow({
  name: 'auto',
  description: 'Runs the script of the test, with add_note in autoApprove.',
  input: z.object({}),
  version: 1,
  permissions: ['reports:run'],
  autoApprove: ['add_note'],
})
class AutoScripted {
  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx);
  }
}

const TOOLS: ToolDefinition[] = [
  fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
  fromOperation('crm.addNote', { name: 'add_note', description: 'Add a note to the CRM.\nThe CRM keeps each note.' }),
  fromOperation('crm.contractsStrict', { name: 'contracts_strict', description: 'The contracts of a customer, or a failure' }),
];

const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

let harness: Harness | undefined;
let crm: FakeSystem;
let nas: FakeSystem;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

async function start(settings: { maxResultBytes?: number; approvalInputPreview?: number } = {}): Promise<Harness> {
  crm = fakeSystem({ customerByEmail: { id: 'c1', name: 'Acme' }, addNote: { rowCount: 1 } });
  nas = fakeSystem({ contracts: ['nas/c1-2019.pdf'] });
  harness = await newHarness({
    workflows: [Scripted, AutoScripted],
    contexts: [CrmContext],
    tools: TOOLS,
    adapters: {
      'crm-db': fakeAdapter(crm, crmOperations, 'crm-db'),
      drive: fakeAdapter(fakeSystem({ contracts: ['drive/c1-2026.pdf'] }), contractOperations),
      nas: fakeAdapter(nas, contractOperations),
    },
    secrets: { 'connection.crm-db': 'pw-1' },
    settings,
  });
  return harness;
}

/** Runs the script as the account, Alice by default, and returns the finished run. */
async function runScript(h: Harness, body: Script, options: { account?: Harness['alice']; workflow?: string } = {}) {
  const account = options.account ?? h.alice;
  script = body;
  const id: RunId = await h.run(sessionCaller(account), options.workflow ?? 'scripted');
  const end = Date.now() + 10_000;
  for (;;) {
    const row = await h.runtime.records.read(id);
    if (row !== undefined && FINISHED.includes(row.status)) break;
    if (Date.now() > end) throw new Error('The run did not finish.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return h.access.scope(() => h.runtime.runs.get(sessionCaller(account), id));
}

/** The tool set of the three tools. */
function toolSet(h: Harness, options?: Parameters<Harness['tools']['forModel']>[1]): ModelToolSet {
  return h.tools.forModel(['lookup_customer', 'add_note', 'contracts_strict'], options);
}

describe('tools.forModel', () => {
  it('gives the name, the description and the input schema of each offered tool, once', async () => {
    const h = await start();
    const set = h.tools.forModel(['lookup_customer', 'add_note', 'lookup_customer']);
    expect(set.definitions).toEqual([
      { name: 'lookup_customer', description: 'Find a customer by email address', inputSchema: h.registry.get('lookup_customer')!.inputSchema },
      { name: 'add_note', description: 'Add a note to the CRM.\nThe CRM keeps each note.', inputSchema: h.registry.get('add_note')!.inputSchema },
    ]);
    expect(set.definitions[0]!.inputSchema).toMatchObject({ type: 'object', properties: { email: { type: 'string' } } });
  });

  it('refuses a tool that the registry does not have', async () => {
    const h = await start();
    let error: unknown;
    try {
      h.tools.forModel(['lookup_customer', 'send_invoice']);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('invalid_input');
    expect((error as ZelkovaError).message).toContain('send_invoice');
  });
});

describe('ModelToolSet.check', () => {
  it('asks for no approval for a read tool', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('check', () => toolSet(h).check('lookup_customer', { email: 'a@example.com' })));
    expect(run.result).toEqual({ ok: true, approval: null });
    expect(crm.calls).toEqual([]);
  });

  it('asks the starter, a person, to approve an action tool that is not in autoApprove', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('check', () => toolSet(h).check('add_note', { note: 'Hello' })));
    const result = run.result as { ok: true; approval: { question: string; rule: unknown } };
    expect(result.ok).toBe(true);
    expect(result.approval.rule).toEqual({ starter: true, humanOnly: true });
    expect(result.approval.question).toBe(
      [
        'The model asks to call the action tool `add_note`. The description of the tool is:',
        '',
        '> Add a note to the CRM.',
        '> The CRM keeps each note.',
        '',
        'The input of the call is:',
        '',
        '```json',
        '{\n  "note": "Hello"\n}',
        '```',
        '',
        'Do you approve this call?',
      ].join('\n'),
    );
    expect(crm.calls).toEqual([]);
  });

  it('uses options.approval.from as the rule, always with humanOnly', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) =>
      ctx.step('check', () =>
        toolSet(h, { approval: { from: { permission: 'crm:write', excludeStarter: true } } }).check('add_note', { note: 'Hello' }),
      ),
    );
    expect((run.result as { approval: { rule: unknown } }).approval.rule).toEqual({
      permission: 'crm:write',
      excludeStarter: true,
      humanOnly: true,
    });
  });

  it('asks for no approval for an action tool in the autoApprove of the workflow', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('check', () => toolSet(h).check('add_note', { note: 'Hello' })), { workflow: 'auto' });
    expect(run.result).toEqual({ ok: true, approval: null });
  });

  it('returns invalid_input for an unknown tool, a tool outside the set and an invalid input, and logs each one', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) =>
      ctx.step('check', async () => {
        const set = h.tools.forModel(['lookup_customer']);
        return {
          unknown: await set.check('send_invoice', {}),
          outside: await set.check('add_note', { note: 'Hello' }),
          invalid: await set.check('lookup_customer', { email: 'not an email' }),
        };
      }),
    );
    expect(run.status).toBe('succeeded');
    const result = run.result as Record<string, { ok: false; error: { code: string; message: string } }>;
    expect(result.unknown).toEqual({ ok: false, error: { code: 'invalid_input', message: 'The tool "send_invoice" does not exist.' } });
    expect(result.outside).toEqual({ ok: false, error: { code: 'invalid_input', message: 'The tool "add_note" does not exist.' } });
    expect(result.invalid!.error.code).toBe('invalid_input');
    expect(result.invalid!.error.message).toContain('The input of the tool "lookup_customer" is not valid');
    expect(result.invalid!.error.message).toContain('email');
    const entries = h.entries.filter((e) => e.kind === 'tool.call');
    expect(entries.map((e) => [e.name, e.errorCode, e.meta?.model])).toEqual([
      ['send_invoice', 'invalid_input', true],
      ['add_note', 'invalid_input', true],
      ['lookup_customer', 'invalid_input', true],
    ]);
  });

  it('returns permission_denied when the starter does not have the permission of the tool', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('check', () => toolSet(h).check('lookup_customer', { email: 'a@example.com' })), {
      account: h.bob,
    });
    expect(run.status).toBe('succeeded');
    expect((run.result as { ok: boolean; error: { code: string } }).ok).toBe(false);
    expect((run.result as { error: { code: string } }).error.code).toBe('permission_denied');
    expect(h.entries.find((e) => e.kind === 'tool.call')).toMatchObject({ errorCode: 'permission_denied', meta: { model: true, effect: 'read' } });
  });

  it('cuts the input of a long call at tools.approvalInputPreview, and states the cut', async () => {
    const h = await start({ approvalInputPreview: 20 });
    const note = 'x'.repeat(100);
    const run = await runScript(h, (ctx) => ctx.step('check', () => toolSet(h).check('add_note', { note })));
    const question = (run.result as { approval: { question: string } }).approval.question;
    const json = JSON.stringify({ note }, null, 2);
    expect(question).toContain(`\`\`\`json\n${json.slice(0, 20)}\n\`\`\``);
    expect(question).not.toContain(json);
    expect(question).toContain(`The input has ${json.length} characters. This question shows only the first 20 characters.`);
  });
});

describe('approvalQuestion', () => {
  it('shows a short input in full, without a statement of a cut', () => {
    const question = approvalQuestion({ name: 'add_note', description: 'Add a note' }, { note: 'Hi' }, 2_000);
    expect(question).toContain('{\n  "note": "Hi"\n}');
    expect(question).not.toContain('characters');
  });

  it('ends with a question that the answer buttons answer, also after a cut', () => {
    const short = approvalQuestion({ name: 'add_note', description: 'Add a note' }, { note: 'Hi' }, 2_000);
    const cut = approvalQuestion({ name: 'add_note', description: 'Add a note' }, { note: 'x'.repeat(50) }, 20);
    expect(short.endsWith('\n\nDo you approve this call?')).toBe(true);
    expect(cut.endsWith('characters.\n\nDo you approve this call?')).toBe(true);
  });

  it('uses a fence longer than each backtick run of the input', () => {
    const question = approvalQuestion({ name: 'add_note', description: 'Add a note' }, { note: '````' }, 2_000);
    expect(question).toContain('`````json\n');
    expect(question).toContain('\n`````\n');
  });
});

describe('ModelToolSet.run', () => {
  it('runs the call and writes one tool.call entry with model and the approver', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) =>
      ctx.step('run', () => toolSet(h).run('add_note', { note: 'Hello' }, { approver: h.bob })),
    );
    expect(run.result).toEqual({ ok: true, value: { rowCount: 1 } });
    expect(crm.calls.map((c) => [c.operation, c.input])).toEqual([['addNote', { note: 'Hello' }]]);
    const entries = h.entries.filter((e) => e.kind === 'tool.call');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'add_note', outcome: 'ok', meta: { model: true, effect: 'action', approver: h.bob } });
  });

  it('writes no approver when the call had no approval', async () => {
    const h = await start();
    await runScript(h, (ctx) => ctx.step('run', () => toolSet(h).run('lookup_customer', { email: 'a@example.com' })));
    const entry = h.entries.find((e) => e.kind === 'tool.call');
    expect(entry).toMatchObject({ outcome: 'ok', meta: { model: true } });
    expect(entry?.meta).not.toHaveProperty('approver');
  });

  it('checks the permission again, and returns permission_denied without a call to the adapter', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('run', () => toolSet(h).run('lookup_customer', { email: 'a@example.com' })), {
      account: h.bob,
    });
    expect(run.status).toBe('succeeded');
    expect((run.result as { error: { code: string } }).error.code).toBe('permission_denied');
    expect(crm.calls).toEqual([]);
  });

  it('returns invalid_input for an invalid input and a tool outside the set', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) =>
      ctx.step('run', async () => {
        const set = h.tools.forModel(['lookup_customer']);
        return { invalid: await set.run('lookup_customer', { email: 3 }), outside: await set.run('add_note', { note: 'Hi' }) };
      }),
    );
    const result = run.result as Record<string, { ok: boolean; error: { code: string } }>;
    expect(result.invalid!.error.code).toBe('invalid_input');
    expect(result.outside!.error.code).toBe('invalid_input');
    expect(crm.calls).toEqual([]);
  });

  it('returns invalid_input for a result over tools.maxResultBytes, and asks for a narrower call', async () => {
    const h = await start({ maxResultBytes: 10 });
    const run = await runScript(h, (ctx) => ctx.step('run', () => toolSet(h).run('lookup_customer', { email: 'a@example.com' })));
    expect(run.status).toBe('succeeded');
    const result = run.result as { ok: false; error: { code: string; message: string } };
    expect(result.error.code).toBe('invalid_input');
    expect(result.error.message).toContain('narrower input');
  });

  it('throws an error that the step must retry, such as source_unavailable', async () => {
    const h = await start();
    nas.failure = { error: unavailable(), times: 100 };
    const run = await runScript(h, (ctx) => ctx.step('run', () => toolSet(h).run('contracts_strict', { customerId: 'c1' })));
    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'source_unavailable', step: 'run' });
  });

  it('throws internal outside a step', async () => {
    const h = await start();
    let outside: unknown;
    const run = await runScript(h, async () => {
      try {
        await toolSet(h).run('lookup_customer', { email: 'a@example.com' });
      } catch (error) {
        outside = error;
      }
      return null;
    });
    expect(run.status).toBe('succeeded');
    expect((outside as ZelkovaError).code).toBe('internal');
    expect(crm.calls).toEqual([]);
  });
});
