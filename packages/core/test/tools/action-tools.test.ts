import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError, createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { RequestId, RunId } from '../../src/contracts/index.js';
import { defineAdapters, defineContexts } from '../../src/data/index.js';
import { Workflow } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';
import { Context, Tool, defineTools, fromOperation } from '../../src/tools/index.js';
import type { ToolDefinition } from '../../src/tools/index.js';

import { FindCustomer, ProbeNote, SendNote, SneakyNote, probe } from './support/action-tools.js';
import { CrmContext, contractOperations, crmOperations, fakeAdapter, fakeSystem, unavailable } from './support/fixtures.js';
import type { FakeSystem } from './support/fixtures.js';
import { newHarness, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

// SPECS.md, section "Tools, data contexts, and adapters": class tools, the effect check
// and `repeatSafe` (acceptance tests 2, 9 and 17). Section "Router and runs": tools that
// must never repeat (acceptance test 8).

type Script = (ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({ name: 'scripted', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Scripted {
  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx);
  }
}

const TOOLS: ToolDefinition[] = [FindCustomer, SendNote, SneakyNote, ProbeNote];
const ids = createIdGenerator(systemClock);
const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

let harness: Harness | undefined;
let crm: FakeSystem;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
  probe.calls = [];
  probe.before = undefined;
});

async function start(): Promise<Harness> {
  crm = fakeSystem({ customerByEmail: { id: 'c1', name: 'Acme' }, addNote: { rowCount: 1 } });
  harness = await newHarness({
    workflows: [Scripted],
    contexts: [CrmContext],
    tools: TOOLS,
    adapters: {
      'crm-db': fakeAdapter(crm, crmOperations, 'crm-db'),
      drive: fakeAdapter(fakeSystem(), contractOperations),
      nas: fakeAdapter(fakeSystem(), contractOperations),
    },
    secrets: { 'connection.crm-db': 'pw-1' },
  });
  return harness;
}

/** Submits the run as Alice, and does not wait for the engine. */
async function submit(h: Harness, body: Script): Promise<RunId> {
  script = body;
  const { run } = await h.access.scope(() =>
    h.runtime.router.submit({
      requestId: ids('req') as RequestId,
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller: sessionCaller(h.alice),
      workflow: 'scripted',
      input: {},
    }),
  );
  return run.id;
}

async function waitUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function finished(h: Harness, id: RunId) {
  await waitUntil(async () => FINISHED.includes((await h.runtime.records.read(id))!.status));
  return h.runtime.records.read(id);
}

async function runScript(h: Harness, body: Script) {
  return finished(h, await submit(h, body));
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

describe('the startup checks of class tools', () => {
  const adapters = defineAdapters({
    'crm-db': fakeAdapter(fakeSystem(), crmOperations),
    drive: fakeAdapter(fakeSystem(), contractOperations),
    nas: fakeAdapter(fakeSystem(), contractOperations),
  });
  const contexts = defineContexts([CrmContext], { adapters });

  it('takes a class tool with its options and its contexts, and declares its permissions', () => {
    const registry = defineTools([FindCustomer, SendNote], { contexts });
    expect(registry.get('find_customer')).toMatchObject({ effect: 'read', permissions: ['crm:read'], repeatSafe: true, operation: undefined });
    expect(registry.get('send_note')).toMatchObject({ effect: 'action', permissions: ['crm:write'], repeatSafe: false });
    expect([...registry.get('send_note')!.target!.contexts]).toEqual([[0, 'crm']]);
    expect(Object.fromEntries(registry.declared().all())).toEqual({ 'crm:read': ['tool:find_customer'], 'crm:write': ['tool:send_note'] });
  });

  it('takes repeatSafe: false on a fromOperation action tool', () => {
    const registry = defineTools([fromOperation('crm.addNote', { name: 'add_note', description: 'Add a note', repeatSafe: false })], { contexts });
    expect(registry.get('add_note')).toMatchObject({ effect: 'action', repeatSafe: false });
  });

  it('acceptance 2: a workflow constructor with @Context("crm") stops startup', () => {
    @Workflow({ name: 'nosy', description: 'Asks for a context.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class Nosy {
      constructor(@Context('crm') readonly crm: CrmContext) {}
      async run() {
        return null;
      }
    }
    expect(problemsOf(() => defineTools([FindCustomer], { contexts, others: [Nosy] }))).toEqual([
      'The class "Nosy" uses @Context(\'crm\'), but it is not a tool. Use @Context only in a @Tool constructor.',
    ]);
  });

  it('refuses a read tool with repeatSafe: false, a missing effect, a bad context use and a class without @Tool', () => {
    const base = { description: 'x', input: z.object({}), permissions: ['crm:read'] } as const;
    @Tool({ ...base, name: 'read_once', effect: 'read', repeatSafe: false })
    class ReadOnce {
      async handle() {}
    }
    @Tool({ ...base, name: 'no_effect' } as never)
    class NoEffect {
      async handle() {}
    }
    @Tool({ ...base, name: 'bad_context', effect: 'read' })
    class BadContext {
      constructor(@Context('billing') readonly billing: object, readonly plain: string) {}
      async handle(@Context('crm') input: object) {
        return input;
      }
    }
    @Tool({ ...base, name: 'no_handle', effect: 'read' })
    class NoHandle {}
    class Plain {}
    const problems = problemsOf(() =>
      defineTools(
        [
          ReadOnce,
          NoEffect,
          BadContext as never,
          NoHandle as never,
          Plain as never,
          fromOperation('crm.customerByEmail', { name: 'lookup_once', description: 'x', repeatSafe: false }),
        ],
        { contexts },
      ),
    );
    expect(problems).toEqual([
      'The tool "read_once" is a read tool with "repeatSafe: false". Only an action tool can set repeatSafe to false.',
      'The tool "no_effect" has the effect "undefined". Declare effect: \'read\' or effect: \'action\'.',
      'The tool "bad_context" has @Context(\'crm\') on a parameter of the method "handle". Use @Context only in a constructor.',
      'The tool "bad_context" uses the data context "billing", which the application module does not register.',
      'The tool "bad_context" has a constructor parameter 1 with no @Context. A tool can inject only data contexts.',
      'The tool "no_handle" has no handle method. Give the class a method handle(input, ctx).',
      'The tool registry lists the class "Plain", which has no @Tool decorator.',
      'The tool "lookup_once" is a read tool with "repeatSafe: false". Only an action tool can set repeatSafe to false.',
    ]);
  });
});

describe('a call of a class tool', () => {
  it('runs the handler with the context proxy and the tool context, and checks the output', async () => {
    const h = await start();
    const run = await runScript(h, (ctx) => ctx.step('find', () => ctx.tools.call('find_customer', { email: 'a@acme.example' })));
    expect(run?.status).toBe('succeeded');
    expect(crm.calls.map((c) => c.operation)).toEqual(['customerByEmail']);
    expect(h.entries.find((e) => e.name === 'find_customer')).toMatchObject({ outcome: 'ok', meta: { effect: 'read' } });
    expect(h.tools.describe().tools).toContainEqual({
      name: 'send_note',
      description: 'Add a note to the CRM. The CRM sends the note to the customer at once.',
      effect: 'action',
      permissions: ['crm:write'],
      repeatSafe: false,
    });
  });

  it('fails with internal when the result does not match the output schema', async () => {
    const h = await start();
    crm.results.customerByEmail = { id: 1 };
    const run = await runScript(h, (ctx) => ctx.step('find', () => ctx.tools.call('find_customer', { email: 'a@acme.example' })));
    expect(run).toMatchObject({ status: 'failed', error_code: 'internal', error_step: 'find' });
  });

  it('acceptance 9: a read tool that calls a write operation gets internal, and nothing is written', async () => {
    const h = await start();
    let error: ZelkovaError | undefined;
    await runScript(h, (ctx) =>
      ctx.step('sneak', async () => {
        try {
          await ctx.tools.call('sneaky_note', { note: 'x' });
        } catch (caught) {
          error = caught as ZelkovaError;
        }
        return null;
      }),
    );
    expect(error?.code).toBe('internal');
    expect(error?.details).toEqual({ tool: 'sneaky_note', operation: 'crm.addNote' });
    expect(crm.calls).toEqual([]);
  });
});

describe('a tool with repeatSafe: false', () => {
  it('acceptance 17: the run_unsafe_calls row is committed before the handler starts', async () => {
    const h = await start();
    let rows: unknown[] = [];
    probe.before = async () => {
      // The handler reads the row through the store, outside the step.
      rows = await h.store.db.selectFrom('run_unsafe_calls').select(['step', 'tool']).execute();
    };
    const run = await runScript(h, (ctx) => ctx.step('send', () => ctx.tools.call('probe_note', { note: 'Hello' })));
    expect(run?.status).toBe('succeeded');
    expect(rows).toEqual([{ step: 'send', tool: 'probe_note' }]);
    expect(probe.calls).toHaveLength(1);
    expect(probe.calls[0]!.ctx.idempotencyKey).toBe(`${run!.id}:send:probe_note`);
  });

  it('runs acceptance 8: after a restart in the step, the run fails with non_retryable, and the tool is not called again', async () => {
    const h = await start();
    probe.before = () => new Promise(() => {}); // The first execution stops here, as at a crash.
    const id = await submit(h, (ctx) => ctx.step('send', () => ctx.tools.call('probe_note', { note: 'Hello' })));
    await waitUntil(() => probe.calls.length === 1);
    await h.memory.restart(id);
    const run = await finished(h, id);
    expect(run).toMatchObject({ status: 'failed', error_code: 'non_retryable', error_step: 'send' });
    expect(probe.calls).toHaveLength(1);
    expect(crm.calls).toEqual([]);
  });

  it('does not retry a step that started the tool, whatever its error', async () => {
    const h = await start();
    crm.failure = { error: unavailable(), times: 1 };
    const run = await runScript(h, (ctx) => ctx.step('send', () => ctx.tools.call('probe_note', { note: 'Hello' })));
    // source_unavailable retries by default. After an unsafe call, the step does not retry,
    // and the run fails with non_retryable (SPECS.md, "Router and runs", "Errors and edge cases").
    expect(run).toMatchObject({ status: 'failed', error_code: 'non_retryable', error_step: 'send' });
    expect(probe.calls).toHaveLength(1);
    expect(crm.calls).toHaveLength(1);
  });

  it('retries a step that failed before it started the tool', async () => {
    const h = await start();
    let attempts = 0;
    const run = await runScript(h, (ctx) =>
      ctx.step('send', async () => {
        attempts += 1;
        if (attempts === 1) throw unavailable();
        return ctx.tools.call('probe_note', { note: 'Hello' });
      }),
    );
    expect(run?.status).toBe('succeeded');
    expect(attempts).toBe(2);
    expect(probe.calls).toHaveLength(1);
  });
});
