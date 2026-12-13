import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';
import { defineAdapters, defineContexts, withCallScope } from '../../src/data/index.js';
import { Workflow, runHooks } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';

import { defineTools, fromOperation, typedTools } from '../../src/tools/index.js';
import type { ToolDefinition } from '../../src/tools/index.js';
import {
  CrmContext,
  contractOperations,
  crmOperations,
  fakeAdapter,
  fakeSystem,
  unavailable,
} from './support/fixtures.js';
import type { FakeSystem } from './support/fixtures.js';
import { newHarness, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

/** The body of the scripted workflow. Each test sets it. */
type Script = (ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({ name: 'scripted', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Scripted {
  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx);
  }
}

const TOOLS: ToolDefinition[] = [
  fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
  fromOperation('crm.addNote', { name: 'add_note', description: 'Add a note to the CRM' }),
  fromOperation('crm.contractsFor', { name: 'contracts_for', description: 'The contracts of a customer' }),
  fromOperation('crm.contractsStrict', { name: 'contracts_strict', description: 'The contracts of a customer, or a failure' }),
  fromOperation('crm.badOutput', { name: 'bad_output', description: 'Returns a result that fails its schema' }),
  fromOperation('crm.whoAmI', { name: 'who_am_i', description: 'The operation context' }),
];

interface Systems {
  crm: FakeSystem;
  drive: FakeSystem;
  nas: FakeSystem;
}

let harness: Harness | undefined;
let systems: Systems;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

async function start(options: { secrets?: Record<string, string>; maxResultBytes?: number } = {}): Promise<Harness> {
  systems = {
    crm: fakeSystem({ customerByEmail: { id: 'c1', name: 'Acme' }, addNote: { rowCount: 1 } }),
    drive: fakeSystem({ contracts: ['drive/c1-2026.pdf'] }),
    nas: fakeSystem({ contracts: ['nas/c1-2019.pdf'] }),
  };
  harness = await newHarness({
    workflows: [Scripted],
    contexts: [CrmContext],
    tools: TOOLS,
    adapters: {
      'crm-db': fakeAdapter(systems.crm, crmOperations, 'crm-db'),
      drive: fakeAdapter(systems.drive, contractOperations),
      nas: fakeAdapter(systems.nas, contractOperations),
    },
    secrets: options.secrets ?? { 'connection.crm-db': 'pw-1' },
    ...(options.maxResultBytes !== undefined ? { settings: { maxResultBytes: options.maxResultBytes } } : {}),
  });
  return harness;
}

const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

/** Runs the script as Alice, or as the account, and returns the finished run. */
async function runScript(h: Harness, body: Script, account = h.alice) {
  script = body;
  const id: RunId = await h.run(sessionCaller(account), 'scripted');
  const end = Date.now() + 10_000;
  for (;;) {
    const row = await h.runtime.records.read(id);
    if (row !== undefined && FINISHED.includes(row.status)) break;
    if (Date.now() > end) throw new Error('The run did not finish.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return h.access.scope(() => h.runtime.runs.get(sessionCaller(account), id));
}

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ZelkovaError && error.code === 'invalid_input') return error.details?.problems as string[];
    throw error;
  }
  throw new Error('No problem was found.');
}

describe('the tool registry', () => {
  const adapters = defineAdapters({
    'crm-db': fakeAdapter(fakeSystem(), crmOperations),
    drive: fakeAdapter(fakeSystem(), contractOperations),
    nas: fakeAdapter(fakeSystem(), contractOperations),
  });
  const contexts = defineContexts([CrmContext], { adapters });

  it('acceptance 1: refuses a tool listed twice and a fromOperation that names a missing operation, and names each problem', () => {
    const lookup = fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer' });
    const problems = problemsOf(() =>
      defineTools(
        [lookup, fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Again' }), fromOperation('crm.missing', { name: 'missing_one', description: 'Nothing' })],
        { contexts },
      ),
    );
    expect(problems).toEqual([
      'The tool registry lists the tool "lookup_customer" twice.',
      'The tool "missing_one" names the operation "crm.missing", which no data context has.',
    ]);
  });

  it('refuses an invalid name, a missing or long description, a class without @Tool and an entry that is not a tool', () => {
    class SendInvoice {}
    const problems = problemsOf(() =>
      defineTools(
        [
          fromOperation('crm.customerByEmail', { name: 'Lookup-Customer', description: 'x' }),
          fromOperation('crm.customerByEmail', { name: 'no_description', description: ' ' }),
          fromOperation('crm.customerByEmail', { name: 'long_description', description: 'x'.repeat(1_025) }),
          SendInvoice as never,
          { kind: 'operation', operation: 'crm.customerByEmail', name: 'fake', description: 'x' },
        ],
        { contexts },
      ),
    );
    expect(problems).toEqual([
      'The tool "Lookup-Customer" has a name that does not match ^[a-z][a-z0-9_]{0,62}$.',
      'The tool "no_description" has no description.',
      'The tool "long_description" has a description of 1025 characters. The limit is 1024.',
      'The tool registry lists the class "SendInvoice", which has no @Tool decorator.',
      'The tool registry entry 4 is not a tool. Make each entry with fromOperation or a @Tool class.',
    ]);
  });

  it('reuses the input, the permissions and the effect of the operation, and declares the permissions', () => {
    const registry = defineTools(
      [
        fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer' }),
        fromOperation('crm.addNote', { name: 'add_note', description: 'Add a note' }),
      ],
      { contexts },
    );
    expect(registry.get('lookup_customer')).toMatchObject({ effect: 'read', permissions: ['crm:read'], repeatSafe: true });
    expect(registry.get('add_note')).toMatchObject({ effect: 'action', permissions: ['crm:write'] });
    expect([...registry.names()]).toEqual(['lookup_customer', 'add_note']);
    expect(Object.fromEntries(registry.declared().all())).toEqual({ 'crm:read': ['tool:lookup_customer'], 'crm:write': ['tool:add_note'] });
  });
});

describe('ctx.tools.call', () => {
  it('acceptance 3: throws internal outside a step', async () => {
    const h = await start();
    let outside: unknown;
    const run = await runScript(h, async (ctx) => {
      try {
        await ctx.tools.call('lookup_customer', { email: 'a@example.com' });
      } catch (error) {
        outside = error;
      }
      return null;
    });
    expect(run.status).toBe('succeeded');
    expect(outside).toBeInstanceOf(ZelkovaError);
    expect((outside as ZelkovaError).code).toBe('internal');
    expect(systems.crm.calls).toEqual([]);
  });

  it('calls the operation inside a step, with the operation context and the idempotency key', async () => {
    const h = await start();
    const run = await runScript(h, async (ctx) => {
      const tools = typedTools(ctx.tools);
      const customer = await ctx.step('lookup', () => tools.call('lookup_customer', { email: 'a@example.com' }));
      const who = await ctx.step('who', () => tools.call('who_am_i', {}));
      return { customer, who };
    });
    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({
      customer: { id: 'c1', name: 'Acme' },
      who: { runId: run.id, accountId: h.alice, idempotencyKey: `${run.id}:who:who_am_i` },
    });
    expect(systems.crm.calls.map((c) => [c.operation, c.input, c.ctx.idempotencyKey])).toEqual([
      ['customerByEmail', { email: 'a@example.com' }, `${run.id}:lookup:lookup_customer`],
    ]);
    const entry = h.entries.find((e) => e.name === 'lookup_customer');
    expect(entry).toMatchObject({
      kind: 'tool.call',
      outcome: 'ok',
      runId: run.id,
      accountId: h.alice,
      meta: { model: false, effect: 'read', via: 'session' },
      data: { input: { email: 'a@example.com' } },
    });
    expect(typeof entry?.durationMs).toBe('number');
  });

  it('acceptance 4: a caller without crm:read gets permission_denied, no adapter runs, and one tool.call entry records the denial', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('lookup', () => ctx.tools.call('lookup_customer', { email: 'a@example.com' })), h.bob);
    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'permission_denied', step: 'lookup' });
    expect(systems.crm.calls).toEqual([]);
    const entries = h.entries.filter((e) => e.kind === 'tool.call');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'lookup_customer', outcome: 'error', errorCode: 'permission_denied', accountId: h.bob });
  });

  it('refuses an unknown tool and an input that fails the schema with invalid_input', async () => {
    const h = await start();
    const errors: string[] = [];
    await runScript(h, async (ctx) => {
      for (const [name, input] of [['no_such_tool', {}], ['lookup_customer', { email: 'not an email' }]] as const) {
        await ctx.step(`call-${name}`, async () => {
          try {
            await ctx.tools.call(name, input);
          } catch (error) {
            errors.push((error as ZelkovaError).code);
          }
          return null;
        });
      }
      return null;
    });
    expect(errors).toEqual(['invalid_input', 'invalid_input']);
    expect(systems.crm.calls).toEqual([]);
  });

  it('acceptance 10: a partial operation with the nas adapter down returns the drive results, incomplete, with nas unavailable', async () => {
    const h = await start();
    systems.nas.failure = { error: unavailable(), times: 1 };
    const run = await runScript(h, (ctx) => ctx.step('contracts', () => ctx.tools.call('contracts_for', { customerId: 'c1' })));
    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ value: ['drive/c1-2026.pdf'], incomplete: true, unavailable: ['nas'] });
  });

  it('marks a partial result complete when each adapter answers', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('contracts', () => ctx.tools.call('contracts_for', { customerId: 'c1' })));
    expect(run.result).toEqual({ value: ['drive/c1-2026.pdf', 'nas/c1-2019.pdf'], incomplete: false, unavailable: [] });
  });

  it('acceptance 11: the same operation with fail gives source_unavailable, and the step retries it', async () => {
    const h = await start();
    systems.nas.failure = { error: unavailable(), times: 100 };
    const run = await runScript(h, (ctx) => ctx.step('contracts', () => ctx.tools.call('contracts_strict', { customerId: 'c1' })));
    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'source_unavailable', step: 'contracts' });
    // The harness gives each step 3 attempts.
    expect(systems.nas.calls).toHaveLength(3);

    systems.nas.failure = { error: unavailable(), times: 1 };
    systems.nas.calls.length = 0;
    const again = await runScript(h, (ctx) => ctx.step('contracts', () => ctx.tools.call('contracts_strict', { customerId: 'c1' })));
    expect(again.status).toBe('succeeded');
    expect(again.result).toEqual(['drive/c1-2026.pdf', 'nas/c1-2019.pdf']);
    expect(systems.nas.calls).toHaveLength(2);
  });

  it('lets a partial operation run when access management marked an adapter unavailable at startup', async () => {
    // Without the secret of crm-db, crm-db does not open. contractsFor does not use crm-db.
    const h = await start({ secrets: {} });
    const run = await runScript(h, async (ctx) => {
      const contracts = await ctx.step('contracts', () => ctx.tools.call('contracts_for', { customerId: 'c1' }));
      let lookup: string | undefined;
      await ctx.step('lookup', async () => {
        try {
          await ctx.tools.call('lookup_customer', { email: 'a@example.com' });
        } catch (error) {
          lookup = (error as ZelkovaError).code;
        }
        return null;
      });
      return { contracts, lookup };
    });
    expect(run.result).toEqual({
      contracts: { value: ['drive/c1-2026.pdf', 'nas/c1-2019.pdf'], incomplete: false, unavailable: [] },
      lookup: 'source_unavailable',
    });
  });

  it('refuses a result over tools.maxResultBytes and a result that fails the output schema with internal', async () => {
    const h = await start({ maxResultBytes: 10 });
    const codes: string[] = [];
    await runScript(h, async (ctx) => {
      for (const [name, input] of [['lookup_customer', { email: 'a@example.com' }], ['bad_output', {}]] as const) {
        await ctx.step(name, async () => {
          try {
            await ctx.tools.call(name, input);
          } catch (error) {
            codes.push((error as ZelkovaError).code);
          }
          return null;
        });
      }
      return null;
    });
    expect(codes).toEqual(['internal', 'internal']);
  });

  it('access acceptance 15: a context method that is not an operation cannot use its data client, and no adapter runs', async () => {
    const h = await start();
    let code: string | undefined;
    await runScript(h, (ctx) =>
      ctx.step('raw', async () => {
        const run = runHooks.current();
        const crm = h.data.context<CrmContext>('crm');
        try {
          await withCallScope(
            { tool: 'raw', effect: 'read', caller: run.caller, runId: run.runId, accountId: run.accountId, signal: run.signal, idempotencyKey: 'k' },
            () => crm.rawLookup('a@example.com'),
          );
        } catch (error) {
          code = (error as ZelkovaError).code;
        }
        return null;
      }),
    );
    expect(code).toBe('internal');
    expect(systems.crm.calls).toEqual([]);
  });

  it('refuses a write operation in the call scope of a read tool', async () => {
    const h = await start();
    let error: ZelkovaError | undefined;
    await runScript(h, (ctx) =>
      ctx.step('write', async () => {
        const run = runHooks.current();
        try {
          await withCallScope(
            { tool: 'lookup_customer', effect: 'read', caller: run.caller, runId: run.runId, accountId: run.accountId, signal: run.signal, idempotencyKey: 'k' },
            () => h.data.call('crm.addNote', { note: 'x' }),
          );
        } catch (caught) {
          error = caught as ZelkovaError;
        }
        return null;
      }),
    );
    expect(error?.code).toBe('internal');
    expect(error?.details).toEqual({ tool: 'lookup_customer', operation: 'crm.addNote' });
    expect(systems.crm.calls).toEqual([]);
  });

  it('runs an action tool on a write operation', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('note', () => ctx.tools.call('add_note', { note: 'Called Acme.' })));
    expect(run.result).toEqual({ rowCount: 1 });
    expect(h.entries.find((e) => e.name === 'add_note')?.meta).toMatchObject({ effect: 'action' });
  });

  it('opens the adapter with the credential of its connection secret', async () => {
    const h = await start();
    expect(h.access.connections().map((c) => [c.adapter, c.kind, c.secret, c.status])).toEqual([
      ['crm-db', 'fake', 'connection.crm-db', 'available'],
      ['drive', 'fake', null, 'available'],
      ['nas', 'fake', null, 'available'],
    ]);
  });
});

describe('describe()', () => {
  it('lists the contexts with their operations and the tools', async () => {
    const h = await start();
    const description = h.tools.describe();
    expect(description.contexts).toEqual([
      {
        name: 'crm',
        restrictedModels: null,
        adapters: ['crm-db', 'drive', 'nas'],
        operations: [
          { name: 'customerByEmail', permissions: ['crm:read'], effect: 'read', onSourceFailure: 'fail' },
          { name: 'whoAmI', permissions: ['crm:read'], effect: 'read', onSourceFailure: 'fail' },
          { name: 'addNote', permissions: ['crm:write'], effect: 'write', onSourceFailure: 'fail' },
          { name: 'contractsFor', permissions: ['crm:read'], effect: 'read', onSourceFailure: 'partial' },
          { name: 'contractsStrict', permissions: ['crm:read'], effect: 'read', onSourceFailure: 'fail' },
          { name: 'badOutput', permissions: ['crm:read'], effect: 'read', onSourceFailure: 'fail' },
        ],
      },
    ]);
    // The tools are in name order.
    expect(description.tools.map((t) => t.name)).toEqual([...description.tools.map((t) => t.name)].sort());
    expect(description.tools.find((t) => t.name === 'lookup_customer')).toEqual({
      name: 'lookup_customer',
      description: 'Find a customer by email address',
      effect: 'read',
      permissions: ['crm:read'],
      repeatSafe: true,
    });
    expect(description.tools.map((t) => [t.name, t.effect])).toContainEqual(['add_note', 'action']);
  });
});
