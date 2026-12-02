import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { Caller, RunId, WaitId } from '../../src/contracts/index.js';
import { RECV_TIMEOUT_SECONDS, Workflow, dbosExecutor, memoryExecutor, recvTimeoutSeconds } from '../../src/runtime/index.js';
import type { Executor, ExecutorFactory, MemoryExecutor, RunStatus, RunView, WorkflowContext } from '../../src/runtime/index.js';
import { MISSED_WAKE_AGE_MS, wakeWaitingRunsTask } from '../../src/runtime/sweeper.js';

import { manualClock } from '../logger/support/clock.js';
import type { ManualClock } from '../logger/support/clock.js';
import { FakeDbos } from './support/fake-dbos.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

// The wait timeouts and sweeper task 3 of SPECS.md, section "Router and runs", part
// "4. Behavior" (Waits, step 4, and Sweeper, task 3), and acceptance tests 11, 12, 17
// and 30.

type Script = (input: unknown, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({ name: 'timed', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Timed {
  run(input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

const DAY_MS = 86_400_000;

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  harness = await newHarness({ workflows: [Timed], ...options });
  return harness;
}

async function submit(h: Harness): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), 'timed', {})));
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

function view(h: Harness, caller: Caller, id: RunId): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.get(caller, id));
}

function answer(h: Harness, id: RunId, waitId: WaitId, value: unknown): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.alice), id, { waitId, value }));
}

/** Waits until the run waits, and returns the ID of its open wait. */
async function waitingAt(h: Harness, id: RunId): Promise<WaitId> {
  await waitUntil(async () => (await status(h, id)) === 'waiting');
  const { rows } = await h.pg.query<{ id: WaitId }>(`select id from run_waits where run_id = $1 and status = 'open'`, [id]);
  return rows[0]!.id;
}

async function waitRow(h: Harness, waitId: WaitId) {
  const { rows } = await h.pg.query<{ status: string; answered_by: string | null; delivered: boolean; timeout_at: Date | null }>(
    'select status, answered_by, delivered_at is not null as delivered, timeout_at from run_waits where id = $1',
    [waitId],
  );
  return rows[0]!;
}

/**
 * The in-memory engine behind a wrapper. While `dropSends` is true, the wrapper drops
 * each message, as an instance that stops after it records an answer and before it sends.
 */
function droppingEngine(): { factory: ExecutorFactory; memory: MemoryExecutor; executor: () => Executor; control: { dropSends: boolean } } {
  const memory = memoryExecutor({ out: () => {}, random: () => 0.5 });
  const control = { dropSends: false };
  let made: Executor | undefined;
  const factory: ExecutorFactory = async (host) => {
    const inner = await memory.factory(host);
    made = {
      ...inner,
      send: async (runId, topic) => {
        if (control.dropSends) throw new Error('The instance stopped before it sent the message.');
        await inner.send!(runId, topic);
      },
    };
    return made;
  };
  return { factory, memory, executor: () => made!, control };
}

describe('wait timeouts', () => {
  it('acceptance 11: after 3 days, a wait with a default continues with the default, and answered_by is null', async () => {
    const clock: ManualClock = manualClock();
    const h = await start({ clock, memory: { random: () => 0.5 } });
    let after = 0;
    script = async (_input, ctx) => {
      const value = await ctx.waitForInput({ question: 'Approve?', schema: z.object({ approve: z.boolean() }), timeout: '3d', default: { approve: false } });
      return ctx.step('after', async () => ({ ...value, after: ++after }));
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    expect((await waitRow(h, waitId)).timeout_at!.getTime()).toBe(clock.now().getTime() + 3 * DAY_MS);

    clock.advance(3 * DAY_MS - 1);
    await settle();
    expect(await status(h, id)).toBe('waiting');

    clock.advance(1);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ approve: false, after: 1 });
    expect(await waitRow(h, waitId)).toMatchObject({ status: 'answered', answered_by: null, delivered: true });
    expect(h.lines).not.toContainEqual(expect.objectContaining({ level: 'error' }));
  });

  it('acceptance 12: after 3 days, a wait without a default fails the run with timeout', async () => {
    const clock: ManualClock = manualClock();
    const h = await start({ clock, memory: { random: () => 0.5 } });
    let after = 0;
    script = async (_input, ctx) => {
      try {
        await ctx.waitForInput({ name: 'approval', question: 'Approve?', schema: z.boolean(), timeout: '3d' });
      } catch {
        // The workflow code cannot continue after a wait that failed the run.
      }
      return ctx.step('after', async () => ++after);
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    clock.advance(3 * DAY_MS);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'timeout', step: 'approval' });
    expect(await waitRow(h, waitId)).toMatchObject({ status: 'timed_out', answered_by: null, delivered: true });
    await waitUntil(() => h.memory!.executing().length === 0);
    expect(after).toBe(0);
    expect(h.memory!.saved(id)!.steps.map((s) => s.name)).toEqual([
      '$start',
      '$wait:approval#open',
      '$wait:approval#read-1',
      '$recv#1',
      '$wait:approval#read-2',
      '$wait:approval#close',
    ]);
  });

  it('gives a wait without a timeout option the setting runtime.defaultWaitTimeout', async () => {
    const clock: ManualClock = manualClock();
    const h = await start({ clock, memory: { random: () => 0.5 }, settings: { defaultWaitTimeout: '2h' } });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean() });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    expect((await waitRow(h, waitId)).timeout_at!.getTime()).toBe(clock.now().getTime() + 2 * 60 * 60_000);

    clock.advance(2 * 60 * 60_000);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'timeout' });
  });

  it('fails the run with internal for a wait timeout that is not a duration', async () => {
    const h = await start({ memory: { random: () => 0.5 } });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean(), timeout: 'soon' as never });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'internal' });
  });

  it('keeps an answer that arrives at the moment of the timeout', async () => {
    const clock: ManualClock = manualClock();
    const dbos = new FakeDbos();
    const h = await start({ clock, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Name?', schema: z.string(), timeout: '1m' });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await waitUntil(() => dbos.recvs.length === 1);

    // The run reads its wait after the timeout. The answer commits before the wait closes.
    clock.advance(60_000);
    const original = dbos.runStep.bind(dbos);
    // The wait is still open when the run reads it as expired, so the answer commits
    // between the read and the close of the wait.
    dbos.runStep = async (fn, config) => {
      const output = await original(fn, config);
      if (config.name === '$wait:wait-1#read-2') {
        expect(output).toEqual({ state: 'expired' });
        await answer(h, id, waitId, 'Ada');
      }
      return output;
    };
    await dbos.send(id, null, `wait:${waitId}`);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toBe('Ada');
    expect(await waitRow(h, waitId)).toMatchObject({ status: 'answered', answered_by: h.alice, delivered: true });
  });

  it('acceptance 30: an answer sent between the read of the wait and DBOS.recv makes the call return at once', async () => {
    const dbos = new FakeDbos();
    const h = await start({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Name?', schema: z.string() });
    const original = dbos.runStep.bind(dbos);
    dbos.runStep = async (fn, config) => {
      const output = await original(fn, config);
      // After the first read, and before the run calls DBOS.recv, the answer commits and its message goes out.
      if (config.name === '$wait:wait-1#read-1') {
        const { rows } = await h.pg.query<{ id: WaitId; run_id: RunId }>(`select id, run_id from run_waits where status = 'open'`);
        await answer(h, rows[0]!.run_id, rows[0]!.id, 'Ada');
      }
      return output;
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toBe('Ada');
    expect(dbos.recvs).toHaveLength(1);
    expect(dbos.sends).toHaveLength(1);
  });

  it('gives DBOS.recv the time until the timeout of the wait, at most one hour', () => {
    expect(recvTimeoutSeconds(undefined)).toBe(RECV_TIMEOUT_SECONDS);
    expect(recvTimeoutSeconds(7 * DAY_MS)).toBe(RECV_TIMEOUT_SECONDS);
    expect(recvTimeoutSeconds(90_500)).toBe(91);
    expect(recvTimeoutSeconds(10)).toBe(1);
  });
});

describe('sweeper task 3', () => {
  it('acceptance 17: wakes a run whose answer has no message, after 30 seconds', async () => {
    const clock: ManualClock = manualClock();
    const engine = droppingEngine();
    const h = await start({ clock, executor: engine.factory });
    let after = 0;
    script = async (_input, ctx) => {
      const value = await ctx.waitForInput({ question: 'Name?', schema: z.string() });
      return ctx.step('after', async () => `${value} ${++after}`);
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    engine.control.dropSends = true;
    await answer(h, id, waitId, 'Ada');
    engine.control.dropSends = false;
    await settle();
    expect(await status(h, id)).toBe('waiting');

    // An answer of 30 seconds ago or less can still have its message on the way.
    clock.advance(MISSED_WAKE_AGE_MS);
    await h.runtime.sweep();
    await settle();
    expect(await status(h, id)).toBe('waiting');

    clock.advance(1);
    await h.runtime.sweep();
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toBe('Ada 1');
    expect(h.lines).toContainEqual(expect.objectContaining({ msg: 'The sweeper woke a waiting run.', runId: id, reason: 'answered' }));
  });

  it('resumes a run only once when two sweepers run at the same moment', async () => {
    const clock: ManualClock = manualClock();
    const engine = droppingEngine();
    const h = await start({ clock, executor: engine.factory });
    let after = 0;
    script = async (_input, ctx) => {
      const value = await ctx.waitForInput({ question: 'Name?', schema: z.string() });
      return ctx.step('after', async () => `${value} ${++after}`);
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    engine.control.dropSends = true;
    await answer(h, id, waitId, 'Ada');
    engine.control.dropSends = false;
    clock.advance(MISSED_WAKE_AGE_MS + 1);

    // A second instance runs its own task 3 at the same moment.
    const other = wakeWaitingRunsTask({ store: h.store, executor: engine.executor, clock, out: () => {} });
    await Promise.all([h.runtime.sweep(), other.run()]);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    await waitUntil(() => engine.memory.executing().length === 0);

    expect(after).toBe(1);
    const steps = engine.memory.saved(id)!.steps.map((s) => s.name);
    expect(steps.filter((name) => name === '$wait:wait-1#close')).toHaveLength(1);
    expect(steps.filter((name) => name.startsWith('after#'))).toHaveLength(1);
    expect(await waitRow(h, waitId)).toMatchObject({ status: 'answered', delivered: true });
  });

  it('wakes a run whose DBOS.recv did not end at the timeout of the wait', async () => {
    const clock: ManualClock = manualClock();
    const dbos = new FakeDbos();
    const h = await start({ clock, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean(), timeout: '90s', default: true });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await waitUntil(() => dbos.recvs.length === 1);
    // The fake DBOS.recv never times out. Only a message ends it.
    expect(dbos.recvs[0]!.timeoutSeconds).toBe(90);

    clock.advance(89_000);
    await h.runtime.sweep();
    await settle();
    expect(dbos.sends).toEqual([]);

    clock.advance(1_000);
    await h.runtime.sweep();
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect(dbos.sends).toEqual([{ workflowID: id, message: null, topic: `wait:${waitId}` }]);
    expect((await view(h, sessionCaller(h.alice), id)).result).toBe(true);
    expect(await waitRow(h, waitId)).toMatchObject({ status: 'answered', answered_by: null, delivered: true });
    expect(h.lines).toContainEqual(expect.objectContaining({ msg: 'The sweeper woke a waiting run.', runId: id, reason: 'timeout' }));
  });

  it('does not time out or wake a cancelled wait', async () => {
    const clock: ManualClock = manualClock();
    const dbos = new FakeDbos();
    const h = await start({ clock, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean(), timeout: '1m' });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await h.access.scope(() => h.runtime.runs.cancel(sessionCaller(h.alice), id));

    clock.advance(2 * 60_000);
    await h.runtime.sweep();
    await settle();
    expect(dbos.sends).toEqual([]);
    expect(await status(h, id)).toBe('cancelled');
    expect((await waitRow(h, waitId)).status).toBe('cancelled');
  });
});
