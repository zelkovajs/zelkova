import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { Caller, RunId, WaitId } from '../../src/contracts/index.js';

import {
  Workflow,
  createInstanceLimiter,
  createRunExecution,
  dbosExecutor,
  memoryExecutor,
  waitTopic,
} from '../../src/runtime/index.js';
import type { Durable, Executor, ExecutorHost, MemoryExecutor, RunStatus, RunView, WorkflowContext } from '../../src/runtime/index.js';
import { rejection } from '../access/support/fakes.js';
import { FakeDbos } from './support/fake-dbos.js';
import { grantCaller, newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

// The cancellation of SPECS.md, section "Router and runs", part "4. Behavior"
// (Cancellation), and its acceptance tests 14, 21 and 31, on the in-memory engine.

type Script = (input: { marker?: string }, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

const scriptedInput = z.object({ marker: z.string().optional() });

@Workflow({ name: 'cancelable', description: 'Runs the script of the test.', input: scriptedInput, version: 1, permissions: ['reports:run'], answerPermissions: ['reports:approve'] })
class Cancelable {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

@Workflow({
  name: 'cancelable-single',
  description: 'Runs the script of the test, one run at a time.',
  input: scriptedInput,
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  concurrency: 1,
})
class CancelableSingle {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

/** The answer rule of an approver wait. The workflows of this file declare `reports:approve` in `answerPermissions`. */
const APPROVERS = { permission: 'reports:approve', excludeStarter: true } as const;

let harness: Harness | undefined;
let memory: MemoryExecutor;
let engine: Executor | undefined;
let host: ExecutorHost | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  engine = undefined;
  host = undefined;
  script = async () => null;
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  memory = memoryExecutor({ out: () => {}, random: () => 0.5 });
  harness = await newHarness({
    workflows: [Cancelable, CancelableSingle],
    roles: { approver: ['reports:approve'] },
    executor: async (given) => {
      host = given;
      engine = await memory.factory(given);
      return engine;
    },
    ...options,
  });
  // Alice starts the runs. Bob is an approver. Carol is an administrator.
  harness.roles.set(harness.alice, { appRoles: ['reporter'] });
  harness.roles.set(harness.bob, { appRoles: ['approver'] });
  return harness;
}

async function submit(h: Harness, workflow = 'cancelable', input: unknown = {}): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), workflow, input)));
  return run.id;
}

async function status(h: Harness, id: RunId): Promise<RunStatus | undefined> {
  return (await h.runtime.records.read(id))?.status;
}

/** Waits in real time until the check is true. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

function cancel(h: Harness, caller: Caller, id: RunId, reason?: string): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.cancel(caller, id, reason));
}

function view(h: Harness, caller: Caller, id: RunId): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.get(caller, id));
}

/** Waits until the run waits, and returns the ID of its open wait. */
async function waitingAt(h: Harness, id: RunId): Promise<WaitId> {
  await waitUntil(async () => (await status(h, id)) === 'waiting');
  const { rows } = await h.pg.query<{ id: WaitId }>(`select id from run_waits where run_id = $1 and status = 'open'`, [id]);
  return rows[0]!.id;
}

/** A step that runs until its signal aborts, and records the abort reason. */
function longStep(ctx: WorkflowContext, log: string[], reasons: unknown[]): Promise<unknown> {
  return ctx.step('long', () => {
    log.push('long');
    return new Promise((_, reject) => {
      ctx.signal.addEventListener('abort', () => {
        reasons.push(ctx.signal.reason);
        reject(ctx.signal.reason as Error);
      });
    });
  });
}

describe('runs.cancel', () => {
  it('acceptance 14: the step signal aborts, no later step starts, and the run is cancelled', async () => {
    const h = await start();
    const log: string[] = [];
    const reasons: unknown[] = [];
    script = async (_input, ctx) => {
      await longStep(ctx, log, reasons);
      await ctx.step('after', async () => log.push('after'));
      return 'done';
    };
    const id = await submit(h);
    await waitUntil(() => log.includes('long'));

    const cancelled = await cancel(h, sessionCaller(h.alice), id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('user');
    await waitUntil(() => memory.executing().length === 0);

    expect(log).toEqual(['long']);
    expect(reasons).toHaveLength(1);
    expect((reasons[0] as ZelkovaError).code).toBe('cancelled');
    expect(await status(h, id)).toBe('cancelled');
    // The notification can end the wrapper before the cancel of the engine workflow. So the
    // engine status can be CANCELLED or SUCCESS, and the wrapper saved no finish step.
    expect(memory.saved(id)!.steps.map((step) => step.name)).not.toContain('$finish');
    const { rows } = await h.pg.query<{ finished_at: Date | null; purge_after: Date | null }>(
      'select finished_at, purge_after from runs where id = $1',
      [id],
    );
    expect(rows[0]!.finished_at).not.toBeNull();
    expect(rows[0]!.purge_after).not.toBeNull();
  });

  it('acceptance 31: a waiting run stays cancelled after a late message, and no step runs', async () => {
    const h = await start();
    const log: string[] = [];
    script = async (_input, ctx) => {
      await ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
      await ctx.step('after', async () => log.push('after'));
      return 'sent';
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    const cancelled = await cancel(h, sessionCaller(h.alice), id, 'wrong month');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('wrong month');
    expect(cancelled.wait).toBeUndefined();
    // The cancel of the engine workflow ends the receive, and the run stops.
    await waitUntil(() => memory.executing().length === 0);
    const { rows } = await h.pg.query<{ status: string }>('select status from run_waits where id = $1', [waitId]);
    expect(rows).toEqual([{ status: 'cancelled' }]);
    const steps = memory.saved(id)!.steps.map((step) => step.name);

    // A late message does not start the run again.
    await engine!.send!(id, waitTopic(waitId));
    await memory.restart(id);
    await settle();
    expect(memory.executing()).toEqual([]);
    expect(await status(h, id)).toBe('cancelled');
    expect(memory.saved(id)!.steps.map((step) => step.name)).toEqual(steps);
    expect(log).toEqual([]);
    // The wait is closed, so a late answer gets conflict.
    const late = await rejection(h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.alice), id, { waitId, value: true })));
    expect(late.code).toBe('conflict');
  });

  it('cancels a queued run, which then never starts', async () => {
    const h = await start();
    script = async (input, ctx) => (input.marker === 'first' ? ctx.waitForInput({ question: 'Done?', schema: z.boolean() }) : 'second');
    const first = await submit(h, 'cancelable-single', { marker: 'first' });
    const waitId = await waitingAt(h, first);
    const second = await submit(h, 'cancelable-single', { marker: 'second' });
    await settle();
    expect(await status(h, second)).toBe('queued');

    expect((await cancel(h, sessionCaller(h.alice), second)).status).toBe('cancelled');
    await h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.alice), first, { waitId, value: true }));
    await waitUntil(async () => (await status(h, first)) === 'succeeded');
    await settle();
    expect(await status(h, second)).toBe('cancelled');
    expect(memory.saved(second)!.status).toBe('CANCELLED');
    expect(memory.saved(second)!.steps).toEqual([]);
  });

  it('returns a finished run unchanged', async () => {
    const h = await start();
    script = async () => 'done';
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    const before = await view(h, sessionCaller(h.alice), id);

    const after = await cancel(h, sessionCaller(h.alice), id);
    expect(after).toEqual(before);
    expect(after.cancelReason).toBeUndefined();
  });

  it('lets an administrator in a session cancel with the reason admin, and refuses other callers', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean(), from: APPROVERS });
    const id = await submit(h);
    await waitingAt(h, id);

    // Bob may answer the wait, so he sees the run. He still may not cancel it.
    expect((await rejection(cancel(h, sessionCaller(h.bob), id))).code).toBe('permission_denied');
    // Through an OAuth client, the administrator has no zelkova: permissions, so the run does not exist for her.
    expect((await rejection(cancel(h, grantCaller(h.carol, ['zelkova:runs-all']), id))).code).toBe('not_found');
    expect((await rejection(cancel(h, sessionCaller(h.carol), 'run_00000000000000000000000000' as RunId))).code).toBe('not_found');
    expect(await status(h, id)).toBe('waiting');

    const cancelled = await cancel(h, sessionCaller(h.carol), id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('admin');
  });

  it('refuses a caller who cannot see the run with not_found', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    const id = await submit(h);
    await waitingAt(h, id);
    expect((await rejection(cancel(h, sessionCaller(h.bob), id))).code).toBe('not_found');
    expect(await status(h, id)).toBe('waiting');
  });

  it('refuses an empty reason and a reason longer than 500 characters with invalid_input', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    const id = await submit(h);
    await waitingAt(h, id);
    expect((await rejection(cancel(h, sessionCaller(h.alice), id, ' '))).code).toBe('invalid_input');
    expect((await rejection(cancel(h, sessionCaller(h.alice), id, 'x'.repeat(501)))).code).toBe('invalid_input');
    expect(await status(h, id)).toBe('waiting');
  });

  it('a later start of the wrapper for a cancelled run ends at once and calls the engine for nothing', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    const id = await submit(h);
    await waitingAt(h, id);
    await cancel(h, sessionCaller(h.alice), id);

    const calls: string[] = [];
    const durable: Durable = {
      step: async (name) => {
        calls.push(name);
        return undefined as never;
      },
      sleep: async () => {
        calls.push('sleep');
      },
      recv: async () => {
        calls.push('recv');
      },
    };
    const execution = createRunExecution({ host: host!, limiter: createInstanceLimiter(1), out: () => {} });
    await execution.execute(id, durable);
    expect(calls).toEqual([]);
    expect(await status(h, id)).toBe('cancelled');
  });
});

describe('the cancel of the runs of a suspended account', () => {
  it('acceptance 21: queued, waiting and running runs all end cancelled with the reason account-suspended', async () => {
    const h = await start();
    const log: string[] = [];
    const reasons: unknown[] = [];
    script = async (input, ctx) => {
      if (input.marker === 'wait') return ctx.waitForInput({ question: 'Done?', schema: z.boolean() });
      if (input.marker === 'run') return longStep(ctx, log, reasons);
      return 'queued';
    };
    const waiting = await submit(h, 'cancelable-single', { marker: 'wait' });
    await waitingAt(h, waiting);
    const queued = await submit(h, 'cancelable-single', { marker: 'queued' });
    const running = await submit(h, 'cancelable', { marker: 'run' });
    await waitUntil(() => log.includes('long'));
    await settle();
    expect([await status(h, queued), await status(h, waiting), await status(h, running)]).toEqual(['queued', 'waiting', 'running']);

    expect(await h.runtime.cancelRunsOf(h.alice)).toBe(3);
    await waitUntil(() => memory.executing().length === 0);
    const { rows } = await h.pg.query<{ status: string; cancel_reason: string }>(
      'select status, cancel_reason from runs where id = any($1) order by id',
      [[waiting, queued, running]],
    );
    expect(rows).toEqual(Array(3).fill({ status: 'cancelled', cancel_reason: 'account-suspended' }));
    expect((reasons[0] as ZelkovaError).code).toBe('cancelled');
    // A second call finds no unfinished run.
    expect(await h.runtime.cancelRunsOf(h.alice)).toBe(0);
  });
});

describe('the DBOS executor', () => {
  it('cancels the DBOS workflow, and the run at a wait stops in DBOS.recv', async () => {
    const dbos = new FakeDbos();
    const h = await start({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => {
      await ctx.waitForInput({ question: 'Yes?', schema: z.boolean() });
      return ctx.step('after', async () => 'after');
    };
    const id = await submit(h);
    await waitingAt(h, id);
    await waitUntil(() => dbos.recvs.length === 1);

    await cancel(h, sessionCaller(h.alice), id);
    expect(dbos.cancels).toEqual([id]);
    await Promise.all(dbos.runs);
    expect(dbos.system.workflows.get(id)!.status).toBe('CANCELLED');
    expect(dbos.steps.map((step) => step.name)).not.toContain('after#1');
    expect(await status(h, id)).toBe('cancelled');
  });

  it('cancels its own DBOS workflow when the wrapper ends a cancelled run before the engine cancel (#679)', async () => {
    const dbos = new FakeDbos();
    let release!: () => void;
    dbos.cancelGate = new Promise<void>((resolve) => (release = resolve));
    const h = await start({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    const log: string[] = [];
    const reasons: unknown[] = [];
    script = async (_input, ctx) => longStep(ctx, log, reasons);
    const id = await submit(h);
    await waitUntil(() => log.includes('long'));

    // The notification aborts the step, and the wrapper ends while the engine cancel waits.
    const cancelled = cancel(h, sessionCaller(h.alice), id);
    await waitUntil(() => dbos.selfCancels.length === 1);
    expect(dbos.system.workflows.get(id)!.status).toBe('CANCELLED');
    release();
    await cancelled;
    await Promise.all(dbos.runs);
    expect(dbos.system.workflows.get(id)!.status).toBe('CANCELLED');
    expect(dbos.fenced).toEqual([]);
    expect(await status(h, id)).toBe('cancelled');
  });

  it('does not cancel the DBOS workflow of a run that succeeded', async () => {
    const dbos = new FakeDbos();
    const h = await start({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.step('only', async () => 'done');
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    await Promise.all(dbos.runs);
    expect(dbos.system.workflows.get(id)!.status).toBe('SUCCESS');
    expect([...dbos.cancels, ...dbos.selfCancels]).toEqual([]);
  });
});
