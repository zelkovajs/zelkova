import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createIdGenerator, systemClock } from '../src/contracts/index.js';
import type { Caller, RequestId, RunId } from '../src/contracts/index.js';
import { dbosExecutor, memoryExecutor } from '../src/runtime/index.js';
import type { ExecutorFactory, InstancesTable } from '../src/runtime/index.js';
import { ENDED_RUN_MESSAGE, recoverLockName } from '../src/runtime/sweeper.js';
import { tryHoldAdvisoryLock } from '../src/store/index.js';
import { Workflow, Zelkova, ZelkovaModule } from '../src/index.js';
import type { ExecutorDeps, StartedApplication, WorkflowContext } from '../src/index.js';

import { manualClock } from './logger/support/clock.js';
import type { ManualClock } from './logger/support/clock.js';
import { FakeDbos, FakeSystemDatabase } from './runtime/support/fake-dbos.js';
import { BASE_CONFIG, configFile, migrated, newDatabase, newProject, testOptions } from './support/app.js';
import type { Database, Project } from './support/app.js';

// These tests run several instances on one PGlite. Each instance has its own fake DBOS,
// and the fakes share one `FakeSystemDatabase`, as instances share the DBOS tables.
// DBOS itself does not run on PGlite (decision 0001), and one process holds one DBOS.
// So a test with the real DBOS on two instances needs a real server: see
// `sweeper-postgres.test.ts`.

const ids = createIdGenerator(systemClock);

/** Each call of a step. The first `blocked` calls of `b` never return, as if their process stopped in the step. */
const calls: string[] = [];
let blocked = 1;
/** When it is not null, each call of `b` waits for it, as a long step does. */
let gate: Promise<void> | null = null;

@Workflow({ name: 'slow-report', description: 'Runs three steps.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class SlowReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    await ctx.step('a', async () => {
      calls.push('a');
      return 1;
    });
    await ctx.step('b', async () => {
      calls.push('b');
      if (blocked > 0) {
        blocked -= 1;
        await new Promise(() => {});
      }
      if (gate !== null) await gate;
      return 2;
    });
    return ctx.step('c', async () => {
      calls.push('c');
      return 'done';
    });
  }
}

@ZelkovaModule({ workflows: [SlowReport], roles: { analyst: ['reports:run'] } })
class SlowModule {}

/** Version 2 of `slow-report`, as the code of a newer instance. */
@Workflow({ name: 'slow-report', description: 'Runs three steps.', input: z.object({}), version: 2, permissions: ['reports:run'] })
class SlowReportV2 extends SlowReport {}

@ZelkovaModule({ workflows: [SlowReportV2], roles: { analyst: ['reports:run'] } })
class SlowModuleV2 {}

/** A workflow that only `ExtraModule` has, as a workflow that newer code adds or older code had. */
@Workflow({ name: 'extra-report', description: 'Runs one step.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class ExtraReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('x', async () => 'done');
  }
}

@ZelkovaModule({ workflows: [SlowReport, ExtraReport], roles: { analyst: ['reports:run'] } })
class ExtraModule {}

/** A workflow that waits for an answer after its first step. */
@Workflow({ name: 'approve-report', description: 'Waits for an answer.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class ApproveReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    await ctx.step('before', async () => {
      calls.push('before');
      return 1;
    });
    return ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
  }
}

@ZelkovaModule({ workflows: [SlowReport, ApproveReport], roles: { analyst: ['reports:run'] } })
class ApproveModule {}

/** The resolve function of each call of step `b` of `fenced-report`, in the order of the calls. */
const releases: Array<() => void> = [];
/** When true, the code of `fenced-report` catches each error and returns. */
let catchAll = false;

/** A workflow whose step `b` waits until the test releases that call of the step. */
@Workflow({ name: 'fenced-report', description: 'Runs three steps.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class FencedReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    try {
      await ctx.step('a', async () => 1);
      await ctx.step('b', async () => {
        calls.push('b');
        await new Promise<void>((resolve) => releases.push(resolve));
        return 2;
      });
      return await ctx.step('c', async () => {
        calls.push('c');
        return 'done';
      });
    } catch (error) {
      if (!catchAll) throw error;
      return 'caught';
    }
  }
}

@ZelkovaModule({ workflows: [SlowReport, FencedReport], roles: { analyst: ['reports:run'] } })
class FencedModule {}

type AppModule = typeof SlowModule;

let db: Database;
let made: Project;
let system: FakeSystemDatabase;
const apps: StartedApplication[] = [];

beforeEach(async () => {
  db = await newDatabase();
  made = await newProject({ 'zelkova.config.ts': configFile(BASE_CONFIG) });
  await migrated(db, made.dir);
  system = new FakeSystemDatabase();
  calls.length = 0;
  blocked = 1;
  gate = null;
  releases.length = 0;
  catchAll = false;
}, 30_000);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  await made.remove();
  await db.close();
}, 30_000);

interface Instance {
  app: StartedApplication;
  dbos: FakeDbos;
  /** The clock of the heartbeat and the sweeper. It moves only when the test moves it. */
  clock: ManualClock;
}

/**
 * Starts an instance with the ID `id` and the DBOS executor on a fake DBOS. The shutdown
 * drain waits for a run in a step, so `runtime.shutdownGrace` is short by default.
 */
async function startInstance(id: string, env: Record<string, string> = {}, module: AppModule = SlowModule): Promise<Instance> {
  const dbos = new FakeDbos(system);
  const clock = manualClock(new Date());
  const app = await Zelkova.create(module, {
    ...testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: id, ZELKOVA__RUNTIME__SHUTDOWN_GRACE: '100ms', ...env }),
    instanceLockClock: clock,
    executor: (deps: ExecutorDeps): ExecutorFactory =>
      dbosExecutor({
        instanceId: deps.instanceId,
        databaseUrl: 'postgres://db/zelkova',
        instantiate: deps.instantiate,
        tools: deps.tools,
        out: () => {},
        dbos,
      }),
  });
  apps.push(app);
  await app.start();
  return { app, dbos, clock };
}

/** Starts a run of `slow-report` on the instance. The run stops in step `b`. */
async function startRun(instance: Instance): Promise<RunId> {
  const { runId } = await submitRun(instance);
  await expect.poll(() => calls).toEqual(['a', 'b']);
  return runId;
}

/** Submits a run of the workflow on the instance, and returns at once. */
async function submitRun(instance: Pick<Instance, 'app'>, workflow = 'slow-report'): Promise<{ runId: RunId; caller: Caller }> {
  const alice = ids('acc');
  await db.pg.query(
    `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', $2, 'active', 'member')`,
    [alice, `${alice}@example.com`],
  );
  await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
  const modules = instance.app.modules()!;
  const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
  const { run } = await modules.access.scope(() =>
    modules.runtime.router.submit({
      requestId: ids('req') as RequestId,
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller,
      workflow,
      input: {},
    }),
  );
  return { runId: run.id, caller };
}

/** Makes each enqueue of the instance fail, as if the instance stopped after it recorded the run. */
function failEnqueue(instance: Instance): void {
  instance.dbos.startWorkflow = () => async () => {
    throw new Error('The instance stopped.');
  };
}

/** Moves the creation of the run back by `ms`. */
async function ageRun(id: RunId, ms: number): Promise<void> {
  await db.pg.query(`update runs set created_at = now() - $2 * interval '1 millisecond' where id = $1`, [id, ms]);
}

type InstanceRow = Pick<InstancesTable, 'id' | 'host' | 'stopped_at' | 'recovered_at' | 'last_seen_at' | 'running' | 'logger'>;

async function instanceRow(id: string): Promise<InstanceRow | undefined> {
  const { rows } = await db.pg.query<InstanceRow>('select * from instances where id = $1', [id]);
  return rows[0];
}

async function runStatus(id: RunId): Promise<{ status: string; error_code: string | null }> {
  const { rows } = await db.pg.query<{ status: string; error_code: string | null }>('select status, error_code from runs where id = $1', [id]);
  return rows[0]!;
}

async function cancelReason(id: RunId): Promise<string | null> {
  const { rows } = await db.pg.query<{ cancel_reason: string | null }>('select cancel_reason from runs where id = $1', [id]);
  return rows[0]!.cancel_reason;
}

/** Moves the heartbeat of the instance back by `ms`, as if the instance stopped its heartbeat. */
async function ageHeartbeat(id: string, ms: number): Promise<void> {
  await db.pg.query(`update instances set last_seen_at = now() - $2 * interval '1 millisecond' where id = $1`, [id, ms]);
}

describe('the row of an instance', () => {
  it('holds the ID, the host and the heartbeat, and gets stopped_at at shutdown', async () => {
    const a = await startInstance('worker-a');
    const row = await instanceRow('worker-a');
    expect(row?.host).toBeTruthy();
    expect(row?.stopped_at).toBeNull();
    expect(row?.recovered_at).toBeNull();

    await a.app.stop();
    expect((await instanceRow('worker-a'))?.stopped_at).not.toBeNull();
    // The queues stop before the drain. DBOS then stops without its own wait for the workflows.
    expect(a.dbos.deactivations).toBe(1);
    expect(a.dbos.shutdownOptions).toEqual([undefined]);
  });

  it('sets stopped_at also when the engine fails to stop', async () => {
    const a = await startInstance('worker-a');
    a.dbos.shutdown = async () => {
      throw new Error('The engine cannot stop.');
    };
    await a.app.stop();
    expect((await instanceRow('worker-a'))?.stopped_at).not.toBeNull();
  });

  it('drains a run in a step for the runtime.shutdownGrace of the configuration', async () => {
    const a = await startInstance('worker-a', { ZELKOVA__RUNTIME__SHUTDOWN_GRACE: '500ms' });
    await startRun(a);
    const started = Date.now();
    await a.app.stop();
    expect(Date.now() - started).toBeGreaterThanOrEqual(490);
    expect(a.dbos.shutdowns).toBe(1);
  });

  it('writes last_seen_at again at each runtime.heartbeat', async () => {
    const a = await startInstance('worker-a');
    await ageHeartbeat('worker-a', 120_000);
    const old = (await instanceRow('worker-a'))!.last_seen_at.getTime();
    a.clock.advance(10_000);
    await expect.poll(async () => (await instanceRow('worker-a'))!.last_seen_at.getTime()).toBeGreaterThan(old + 60_000);
  });

  it('writes running and the logger health at the start and at each runtime.heartbeat', async () => {
    const a = await startInstance('worker-a');
    const first = await instanceRow('worker-a');
    expect(first?.running).toBe(0);
    expect(first?.logger).toMatchObject({ status: 'ok', droppedLast5m: 0, lastWriteError: null });

    // The run stops in step `b`, so it holds one place of the instance limit.
    await startRun(a);
    a.clock.advance(10_000);
    await expect.poll(async () => (await instanceRow('worker-a'))?.running).toBe(1);
    expect((await instanceRow('worker-a'))?.logger).toMatchObject({ status: 'ok' });

    await a.app.stop();
    expect((await instanceRow('worker-a'))?.running).toBe(0);
  });

  it('clears stopped_at and recovered_at when an instance with the same ID starts again', async () => {
    const first = await startInstance('worker-a');
    await first.app.stop();
    await db.pg.query(`update instances set recovered_at = now() where id = 'worker-a'`);
    await startInstance('worker-a');
    const row = await instanceRow('worker-a');
    expect(row?.stopped_at).toBeNull();
    expect(row?.recovered_at).toBeNull();
  });
});

// The shutdown drain of SPECS.md, section "Router and runs", part "Shutdown" (#645).
describe('the shutdown drain', () => {
  it('test 18: stops after the grace with two runs in steps, and another instance resumes both', async () => {
    blocked = 2;
    const a = await startInstance('worker-a', { ZELKOVA__RUNTIME__SHUTDOWN_GRACE: '300ms' });
    const first = (await submitRun(a)).runId;
    const second = (await submitRun(a)).runId;
    await expect.poll(() => calls.filter((call) => call === 'b').length).toBe(2);
    const started = Date.now();
    await a.app.stop();
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect((await instanceRow('worker-a'))?.stopped_at).not.toBeNull();

    const b = await startInstance('worker-b');
    await b.app.modules()!.runtime.sweep();
    expect([...b.dbos.recovered].sort()).toEqual([first, second].sort());
    await Promise.all(b.dbos.runs);
    expect((await runStatus(first)).status).toBe('succeeded');
    expect((await runStatus(second)).status).toBe('succeeded');
    // Each step in progress ran again on B. Step `a` ended on A, so it did not run again.
    expect(calls.filter((call) => call === 'a')).toHaveLength(2);
    expect(calls.filter((call) => call === 'b')).toHaveLength(4);
  });

  it('test 40: ends at once with a run at a wait, and another instance recovers the run, which waits there', async () => {
    const a = await startInstance('worker-a', { ZELKOVA__RUNTIME__SHUTDOWN_GRACE: '30s' }, ApproveModule);
    const { runId } = await submitRun(a, 'approve-report');
    await expect.poll(async () => (await runStatus(runId)).status).toBe('waiting');
    const started = Date.now();
    await a.app.stop();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await instanceRow('worker-a'))?.stopped_at).not.toBeNull();

    const b = await startInstance('worker-b', {}, ApproveModule);
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recovered).toEqual([runId]);
    await expect.poll(() => b.dbos.recvs.map((recv) => recv.workflowID)).toEqual([runId]);
    expect((await runStatus(runId)).status).toBe('waiting');
    // The step before the wait returned its saved value on B.
    expect(calls).toEqual(['before']);
  });

  it('test 41: keeps the heartbeat during the drain, so no other instance recovers a run in a long step', async () => {
    blocked = 0;
    let release = (): void => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const settings = { ZELKOVA__RUNTIME__HEARTBEAT: '1s', ZELKOVA__RUNTIME__INSTANCE_TIMEOUT: '5s', ZELKOVA__RUNTIME__SHUTDOWN_GRACE: '30s' };
    const a = await startInstance('worker-a', settings);
    const b = await startInstance('worker-b', settings);
    const runId = await startRun(a);

    // SIGTERM reaches A while the run is in step `b`. The drain starts after the queues stop.
    const stopping = a.app.stop();
    await expect.poll(() => a.dbos.deactivations).toBe(1);
    // runtime.instanceTimeout passes during the drain. A heartbeat of A falls in that time.
    await ageHeartbeat('worker-a', 60_000);
    a.clock.advance(1_000);
    await expect
      .poll(async () => (await db.pg.query<{ fresh: boolean }>(`select last_seen_at > now() - interval '5 seconds' as fresh from instances where id = 'worker-a'`)).rows[0]?.fresh)
      .toBe(true);
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recovered).toEqual([]);
    expect((await instanceRow('worker-a'))?.recovered_at).toBeNull();

    // The step ends on A, and the run ends there before the engine stops.
    release();
    await stopping;
    expect((await runStatus(runId)).status).toBe('succeeded');
    expect(calls).toEqual(['a', 'b', 'c']);
    expect((await instanceRow('worker-a'))?.stopped_at).not.toBeNull();
  });
});

describe('a fenced execution', () => {
  it.each([
    ['test 42: stops and changes no run record, and the execution that owns the workflow sets the final status', false],
    ['stops also when the workflow code catches the error of DBOS and returns', true],
  ])('%s', async (_name, catches) => {
    catchAll = catches;
    const a = await startInstance('worker-a', {}, FencedModule);
    const b = await startInstance('worker-b', {}, FencedModule);
    const { runId } = await submitRun(a, 'fenced-report');
    await expect.poll(() => releases.length).toBe(1);

    // A is slow: its heartbeat is old while it still runs step `b`. B recovers the run,
    // so DBOS gives the workflow to the execution on B, and step `b` starts again there.
    await ageHeartbeat('worker-a', 61_000);
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recovered).toEqual([runId]);
    await expect.poll(() => releases.length).toBe(2);

    // A ends step `b` first. DBOS fenced A out, so A stops and changes no run record.
    releases[0]!();
    await Promise.all(a.dbos.runs);
    expect(a.dbos.fenced).toEqual([runId]);
    expect(await runStatus(runId)).toEqual({ status: 'running', error_code: null });
    expect(a.dbos.steps.map((step) => step.name)).toEqual(['$start', 'a#1']);
    expect(system.workflows.get(runId)?.status).toBe('PENDING');

    // B owns the workflow, so B sets the final status.
    releases[1]!();
    await Promise.all(b.dbos.runs);
    expect(await runStatus(runId)).toEqual({ status: 'succeeded', error_code: null });
    expect(system.workflows.get(runId)?.status).toBe('SUCCESS');
    expect(b.dbos.steps.map((step) => step.name)).toEqual(['b#1', 'c#1', '$finish']);
    expect(calls).toEqual(['b', 'b', 'c']);
  });
});

describe('sweeper task 1', () => {
  it('done 1: an instance with a new ID recovers the runs of an instance that stopped with stopped_at', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    // Instance A stops during step `b`. Its fake DBOS does nothing more, as after a stop.
    await a.app.stop();
    expect(system.workflows.get(runId)?.status).toBe('PENDING');
    expect((await runStatus(runId)).status).toBe('running');

    const b = await startInstance('worker-b');
    // DBOS recovers only the runs of its own executor ID at launch.
    expect(b.dbos.recovered).toEqual([]);
    await b.app.modules()!.runtime.sweep();

    expect(b.dbos.recoverCalls).toEqual([['worker-a']]);
    expect(b.dbos.recovered).toEqual([runId]);
    await Promise.all(b.dbos.runs);
    expect((await runStatus(runId)).status).toBe('succeeded');
    // Step `a` returns its saved output. Only step `b`, which did not end, runs again.
    expect(calls).toEqual(['a', 'b', 'b', 'c']);
    expect((await instanceRow('worker-a'))?.recovered_at).not.toBeNull();

    // The next pass finds no instance to recover.
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recoverCalls).toEqual([['worker-a']]);
  });

  it('done 2: recovers the runs of an instance whose heartbeat is older than runtime.instanceTimeout', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    const b = await startInstance('worker-b');
    const sweep = () => b.app.modules()!.runtime.sweep();

    // A live instance keeps its runs.
    await ageHeartbeat('worker-a', 59_000);
    await sweep();
    expect(b.dbos.recoverCalls).toEqual([]);

    // Instance A stops its heartbeat without a shutdown, as after a SIGKILL.
    await ageHeartbeat('worker-a', 61_000);
    await sweep();
    expect(b.dbos.recoverCalls).toEqual([['worker-a']]);
    await Promise.all(b.dbos.runs);
    expect((await runStatus(runId)).status).toBe('succeeded');
    const row = await instanceRow('worker-a');
    expect(row?.stopped_at).toBeNull();
    expect(row?.recovered_at).not.toBeNull();
  });

  it('uses the runtime.instanceTimeout of the configuration', async () => {
    await startInstance('worker-a');
    const b = await startInstance('worker-b', { ZELKOVA__RUNTIME__INSTANCE_TIMEOUT: '5m' });
    await ageHeartbeat('worker-a', 120_000);
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recoverCalls).toEqual([]);
    await ageHeartbeat('worker-a', 301_000);
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recoverCalls).toEqual([['worker-a']]);
  });

  it('never recovers its own ID', async () => {
    const a = await startInstance('worker-a');
    await ageHeartbeat('worker-a', 120_000);
    await a.app.modules()!.runtime.sweep();
    expect(a.dbos.recoverCalls).toEqual([]);
  });

  it('done 3: two sweepers at the same moment recover a stopped instance once', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    await a.app.stop();
    const b = await startInstance('worker-b');
    const c = await startInstance('worker-c');

    await Promise.all([b.app.modules()!.runtime.sweep(), c.app.modules()!.runtime.sweep()]);
    await Promise.all([b.app.modules()!.runtime.sweep(), c.app.modules()!.runtime.sweep()]);

    expect([...b.dbos.recoverCalls, ...c.dbos.recoverCalls]).toEqual([['worker-a']]);
    await Promise.all([...b.dbos.runs, ...c.dbos.runs]);
    expect((await runStatus(runId)).status).toBe('succeeded');
    expect(calls).toEqual(['a', 'b', 'b', 'c']);
  });

  it('done 3: skips an instance while a different sweeper holds the lock zelkova.recover.<id>', async () => {
    const a = await startInstance('worker-a');
    await startRun(a);
    await a.app.stop();
    const b = await startInstance('worker-b');
    const store = b.app.modules()!.store;

    const other = await tryHoldAdvisoryLock(store.db, recoverLockName('worker-a'));
    expect(other).not.toBeNull();
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recoverCalls).toEqual([]);
    expect((await instanceRow('worker-a'))?.recovered_at).toBeNull();

    // The holder set recovered_at before it released the lock. So this sweeper reads the row again and skips it.
    await db.pg.query(`update instances set recovered_at = now() where id = 'worker-a'`);
    await other!.release();
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.recoverCalls).toEqual([]);
  });

  it('runs at each runtime.sweepInterval', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    await a.app.stop();
    const b = await startInstance('worker-b', { ZELKOVA__RUNTIME__SWEEP_INTERVAL: '5s' });

    b.clock.advance(4_999);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(b.dbos.recoverCalls).toEqual([]);
    b.clock.advance(1);
    await expect.poll(() => b.dbos.recoverCalls).toEqual([['worker-a']]);
    await expect.poll(async () => (await runStatus(runId)).status).toBe('succeeded');
  });
});

describe('sweeper task 2', () => {
  beforeEach(() => {
    blocked = 0;
  });

  it('test 23: enqueues on a different instance a run that its instance recorded but never enqueued', async () => {
    const a = await startInstance('worker-a');
    failEnqueue(a);
    const { runId } = await submitRun(a);
    await a.app.stop();
    expect(system.workflows.has(runId)).toBe(false);

    const b = await startInstance('worker-b');
    // A run that is queued for less than 30 seconds stays as it is.
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.started).toEqual([]);

    await ageRun(runId, 31_000);
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.started.map((s) => s.workflowID)).toEqual([runId]);
    await Promise.all(b.dbos.runs);
    expect((await runStatus(runId)).status).toBe('succeeded');
    expect(calls).toEqual(['a', 'b', 'c']);
  });

  it('done 4: two instances that run the task at the same time enqueue a run once', async () => {
    const a = await startInstance('worker-a');
    failEnqueue(a);
    const { runId } = await submitRun(a);
    await a.app.stop();
    const b = await startInstance('worker-b');
    const c = await startInstance('worker-c');
    await ageRun(runId, 31_000);

    await Promise.all([b.app.modules()!.runtime.sweep(), c.app.modules()!.runtime.sweep()]);
    await Promise.all([b.app.modules()!.runtime.sweep(), c.app.modules()!.runtime.sweep()]);

    expect([...b.dbos.started, ...c.dbos.started].map((s) => s.workflowID)).toEqual([runId]);
    await Promise.all([...b.dbos.runs, ...c.dbos.runs]);
    expect((await runStatus(runId)).status).toBe('succeeded');
    expect(calls).toEqual(['a', 'b', 'c']);
  });

  it('leaves a queued run that the engine has', async () => {
    blocked = 1;
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    await db.pg.query(`update runs set status = 'queued', started_at = null where id = $1`, [runId]);
    await ageRun(runId, 31_000);
    await a.app.modules()!.runtime.sweep();
    expect(a.dbos.started.map((s) => s.workflowID)).toEqual([runId]);
    expect(calls).toEqual(['a', 'b']);
  });

  it('leaves a queued run of a version that this instance does not have', async () => {
    const a = await startInstance('worker-a', {}, SlowModuleV2);
    failEnqueue(a);
    const { runId } = await submitRun(a);
    await a.app.stop();
    await ageRun(runId, 31_000);

    const b = await startInstance('worker-b');
    await b.app.modules()!.runtime.sweep();
    expect(b.dbos.started).toEqual([]);
    expect((await runStatus(runId)).status).toBe('queued');
  });

  it('test 23 on the memory engine of the testing module: a different instance enqueues the run', async () => {
    const options = testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: 'memory-a' });
    const a = await Zelkova.create(SlowModule, {
      ...options,
      executor: (deps: ExecutorDeps): ExecutorFactory => async (host) => {
        const engine = await memoryExecutor({ instantiate: deps.instantiate, tools: deps.tools, out: () => {} }).factory(host);
        return {
          ...engine,
          enqueue: async () => {
            throw new Error('The instance stopped.');
          },
        };
      },
    });
    apps.push(a);
    await a.start();
    const { runId } = await submitRun({ app: a });
    await a.stop();
    await ageRun(runId, 31_000);

    const b = await Zelkova.create(SlowModule, testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: 'memory-b' }));
    apps.push(b);
    await b.start();
    await b.modules()!.runtime.sweep();
    await expect.poll(async () => (await runStatus(runId)).status).toBe('succeeded');
    expect(calls).toEqual(['a', 'b', 'c']);
  });
});

describe('sweeper task 4', () => {
  it('done 2: cancels an unfinished run of an older version with the reason upgrade, and the caller sees it', async () => {
    const a = await startInstance('worker-a');
    const { runId, caller } = await submitRun(a);
    await expect.poll(() => calls).toEqual(['a', 'b']);

    const b = await startInstance('worker-b', {}, SlowModuleV2);
    await b.app.modules()!.runtime.sweep();

    expect(await runStatus(runId)).toEqual({ status: 'cancelled', error_code: null });
    expect(await cancelReason(runId)).toBe('upgrade');
    // The engine got the cancel of the workflow too.
    expect(b.dbos.cancels).toEqual([runId]);
    const modules = b.app.modules()!;
    const view = await modules.access.scope(() => modules.runtime.runs.get(caller, runId));
    expect(view).toMatchObject({ status: 'cancelled', cancelReason: 'upgrade' });
  });

  it('done 3: leaves an unfinished run of the same or a newer version', async () => {
    const a = await startInstance('worker-a', {}, SlowModuleV2);
    const runId = await startRun(a);
    const b = await startInstance('worker-b');
    await b.app.modules()!.runtime.sweep();
    await a.app.modules()!.runtime.sweep();
    expect((await runStatus(runId)).status).toBe('running');
    expect([...a.dbos.cancels, ...b.dbos.cancels]).toEqual([]);
  });

  it('leaves a finished run of an older version', async () => {
    blocked = 0;
    const a = await startInstance('worker-a');
    const { runId } = await submitRun(a);
    await expect.poll(async () => (await runStatus(runId)).status).toBe('succeeded');
    const b = await startInstance('worker-b', {}, SlowModuleV2);
    await b.app.modules()!.runtime.sweep();
    expect((await runStatus(runId)).status).toBe('succeeded');
    expect(await cancelReason(runId)).toBeNull();
    expect(b.dbos.cancels).toEqual([]);
  });

  it('leaves a run of a workflow that this instance does not have', async () => {
    const a = await startInstance('worker-a', {}, ExtraModule);
    failEnqueue(a);
    const { runId } = await submitRun(a, 'extra-report');
    // Instance B does not have `extra-report`. It cannot tell a removed workflow from a workflow that newer code adds.
    await a.app.stop();
    const b = await startInstance('worker-b');
    await b.app.modules()!.runtime.sweep();
    expect((await runStatus(runId)).status).toBe('queued');
    expect(b.dbos.cancels).toEqual([]);
  });
});

describe('sweeper task 5', () => {
  it('fails, with internal, a running run whose DBOS workflow ended more than 30 seconds after it started', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    system.workflows.get(runId)!.status = 'ERROR';
    const sweep = () => a.app.modules()!.runtime.sweep();

    // A run that started less than 30 seconds ago stays.
    await sweep();
    expect((await runStatus(runId)).status).toBe('running');

    await db.pg.query(`update runs set started_at = now() - interval '31 seconds' where id = $1`, [runId]);
    await sweep();
    expect(await runStatus(runId)).toEqual({ status: 'failed', error_code: 'internal' });
    const view = await a.app.modules()!.access.scope(async () => {
      const row = await a.app.modules()!.runtime.records.read(runId);
      return a.app.modules()!.runtime.records.errorMessage(row!);
    });
    expect(view).toBe(ENDED_RUN_MESSAGE);
  });

  it('fails a queued run whose DBOS workflow ended', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    system.workflows.get(runId)!.status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
    await db.pg.query(`update runs set status = 'queued', started_at = null, created_at = now() - interval '1 minute' where id = $1`, [runId]);
    await a.app.modules()!.runtime.sweep();
    expect(await runStatus(runId)).toEqual({ status: 'failed', error_code: 'internal' });
  });

  it('keeps a run whose DBOS workflow is still pending, and a run that DBOS does not have', async () => {
    const a = await startInstance('worker-a');
    const runId = await startRun(a);
    await db.pg.query(`update runs set started_at = now() - interval '1 hour' where id = $1`, [runId]);
    await a.app.modules()!.runtime.sweep();
    expect((await runStatus(runId)).status).toBe('running');

    system.workflows.delete(runId);
    await a.app.modules()!.runtime.sweep();
    expect((await runStatus(runId)).status).toBe('running');
  });
});

describe('sweeper task 6', () => {
  /** Adds the row of an instance that the test does not start. Each age is in hours, or null. */
  async function oldRow(id: string, stoppedHours: number | null, recoveredHours: number | null): Promise<void> {
    await db.pg.query(
      `insert into instances (id, host, version, started_at, last_seen_at, stopped_at, recovered_at)
       values ($1, 'old-host', '1.0.0', now() - interval '3 days', now() - interval '3 days',
         now() - $2 * interval '1 hour', now() - $3 * interval '1 hour')`,
      [id, stoppedHours, recoveredHours],
    );
  }

  async function rowIds(): Promise<string[]> {
    const { rows } = await db.pg.query<{ id: string }>('select id from instances order by id');
    return rows.map((row) => row.id);
  }

  it('deletes a row whose recovered_at is older than one day', async () => {
    const a = await startInstance('worker-a');
    await oldRow('stopped-recovered', 26, 25);
    await oldRow('lost-recovered', null, 25);
    await oldRow('recovered-recently', 26, 23);
    await oldRow('stopped-recently', 1, null);
    await a.app.modules()!.runtime.sweep();
    // Task 1 recovers `stopped-recently` in the same pass, so its row stays for one more day.
    expect(await rowIds()).toEqual(['recovered-recently', 'stopped-recently', 'worker-a']);
    expect((await instanceRow('stopped-recently'))?.recovered_at).not.toBeNull();
  });

  it('keeps a stopped row until task 1 recovers it, if the engine can recover runs', async () => {
    const a = await startInstance('worker-a');
    await oldRow('stopped-long-ago', 48, null);
    // Task 1 cannot take the lock, so the instance stays without recovered_at.
    const other = await tryHoldAdvisoryLock(a.app.modules()!.store.db, recoverLockName('stopped-long-ago'));
    await a.app.modules()!.runtime.sweep();
    expect(await rowIds()).toEqual(['stopped-long-ago', 'worker-a']);
    await other!.release();
  });

  it('deletes a row whose stopped_at is older than one day, if the engine cannot recover runs', async () => {
    const app = await Zelkova.create(SlowModule, testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: 'memory-a' }));
    apps.push(app);
    await app.start();
    await oldRow('stopped-long-ago', 25, null);
    await oldRow('stopped-recently', 23, null);
    await app.modules()!.runtime.sweep();
    expect(await rowIds()).toEqual(['memory-a', 'stopped-recently']);
  });

  it('never deletes its own row', async () => {
    const a = await startInstance('worker-a');
    await db.pg.query(`update instances set recovered_at = now() - interval '2 days' where id = 'worker-a'`);
    await a.app.modules()!.runtime.sweep();
    expect(await rowIds()).toEqual(['worker-a']);
  });
});
