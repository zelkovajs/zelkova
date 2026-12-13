import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';

import {
  DBOS_APPLICATION_NAME,
  DBOS_APPLICATION_VERSION,
  IDEMPOTENCY_SECRET,
  RUNTIME_MODULE,
  Workflow,
  dbosExecutor,
  dbosRuntimeContribution,
} from '../../src/runtime/index.js';
import type { RunStatus, RuntimeSettingsInput, WorkflowContext } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

let harness: Harness | undefined;

type Script = (ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({ name: 'drained', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Drained {
  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx);
  }
}

@Workflow({ name: 'single', description: 'Runs one at a time.', input: z.object({}), version: 1, permissions: ['reports:run'], concurrency: 1 })
class Single {
  run(): Promise<unknown> {
    return Promise.resolve(null);
  }
}

@Workflow({ name: 'wide', description: 'Runs many at a time.', input: z.object({}), version: 1, permissions: ['reports:run'], concurrency: 8 })
class Wide {
  run(): Promise<unknown> {
    return Promise.resolve(null);
  }
}

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

describe('dbosExecutor', () => {
  it('starts DBOS with the instance ID, a fixed version, no migrations, and one queue for each workflow', async () => {
    const dbos = new FakeDbos();
    harness = await newHarness({
      settings: { maxRunning: 4 },
      executor: dbosExecutor({ instanceId: 'host-1-abcd1234', databaseUrl: 'postgres://db/zelkova', dbos }),
    });

    expect(dbos.config).toEqual({
      name: DBOS_APPLICATION_NAME,
      systemDatabaseUrl: 'postgres://db/zelkova',
      executorID: 'host-1-abcd1234',
      applicationVersion: DBOS_APPLICATION_VERSION,
      runMigrations: false,
      listenQueues: ['monthly-sales-report@2', 'crm-export@1'],
    });
    expect([...dbos.workflows.keys()]).toEqual(['monthly-sales-report@2', 'crm-export@1']);
    expect(dbos.queues).toEqual([
      { name: 'monthly-sales-report@2', options: { workerConcurrency: 4 } },
      { name: 'crm-export@1', options: { workerConcurrency: 4 } },
    ]);

    await harness.close();
    harness = undefined;
    expect(dbos.shutdowns).toBe(1);
  });

  it('starts with a workflow concurrency below runtime.maxRunning, and keeps the worker limit at or below each concurrency', async () => {
    const dbos = new FakeDbos();
    harness = await newHarness({
      settings: { maxRunning: 4 },
      workflows: [Single, Wide],
      executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }),
    });

    expect(dbos.queues.slice(-2)).toEqual([
      { name: 'single@1', options: { workerConcurrency: 1, globalConcurrency: 1 } },
      { name: 'wide@1', options: { workerConcurrency: 4, globalConcurrency: 8 } },
    ]);
  });

  it('enqueues the run on its queue with the run ID only, and saves each step without DBOS retries', async () => {
    const dbos = new FakeDbos();
    const h = (harness = await newHarness({
      executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }),
    }));
    const { run } = await h.access.scope(() =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10', note: 'MARKER-db' })),
    );
    await Promise.all(dbos.runs);

    expect(dbos.started).toEqual([{ workflowID: run.id, queueName: 'monthly-sales-report@2', input: { runId: run.id } }]);
    expect(dbos.steps.map((s) => [s.name, s.retriesAllowed])).toEqual([
      ['$start', false],
      ['draft#1', false],
      ['$finish', false],
    ]);
    expect(JSON.stringify(dbos.steps)).not.toContain('MARKER-db');
    expect(JSON.stringify(dbos.steps)).not.toContain('2026-10');
    const status: RunStatus | undefined = (await h.runtime.records.read(run.id as RunId))?.status;
    expect(status).toBe('succeeded');
  });

  it('stops DBOS if a queue does not register', async () => {
    const dbos = new FakeDbos();
    dbos.registerQueue = async () => {
      throw new ZelkovaError('source_unavailable', 'The database is down.');
    };
    await expect(
      newHarness({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) }),
    ).rejects.toThrow('The database is down.');
    expect(dbos.shutdowns).toBe(1);
  });

  it('migrates the DBOS tables in the upgrade hook of the runtime', async () => {
    const dbos = new FakeDbos();
    const contribution = dbosRuntimeContribution({ databaseUrl: 'postgres://db/zelkova', dbos });
    expect(contribution.module).toBe(RUNTIME_MODULE);
    const created: string[] = [];
    const internalKeys = {
      create: async (name: string) => {
        created.push(name);
      },
    };
    await contribution.upgrade!({ internalKeys } as never);
    expect(created).toEqual([IDEMPOTENCY_SECRET]);
    expect(dbos.migrated).toEqual(['postgres://db/zelkova']);
  });
});

// The shutdown drain of SPECS.md, section "Router and runs", part "Shutdown" (#645).
describe('the shutdown drain of dbosExecutor', () => {
  async function start(dbos: FakeDbos, settings: RuntimeSettingsInput = {}): Promise<Harness> {
    return newHarness({
      settings,
      workflows: [Drained],
      executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }),
    });
  }

  async function submit(h: Harness): Promise<RunId> {
    const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), 'drained', {})));
    return run.id as RunId;
  }

  async function statusOf(h: Harness, id: RunId): Promise<RunStatus | undefined> {
    return (await h.runtime.records.read(id))?.status;
  }

  /** Closes the harness, and returns the real time of the close in milliseconds. */
  async function timedClose(h: Harness): Promise<number> {
    const started = Date.now();
    await h.close();
    harness = undefined;
    return Date.now() - started;
  }

  it('ends at once when each run waits at a wait, with the default grace of 30s', async () => {
    const dbos = new FakeDbos();
    script = async (ctx) => ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    const h = (harness = await start(dbos));
    const id = await submit(h);
    await expect.poll(() => statusOf(h, id)).toBe('waiting');

    expect(await timedClose(h)).toBeLessThan(5_000);
    // The queues stop before the drain. DBOS then gets no timeout, because it waits for each workflow to end.
    expect(dbos.deactivations).toBe(1);
    expect(dbos.shutdownOptions).toEqual([undefined]);
  });

  it('lets a step in progress end, and stops DBOS when the run then waits', async () => {
    const dbos = new FakeDbos();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stepStarted = false;
    script = async (ctx) => {
      await ctx.step('work', async () => {
        stepStarted = true;
        await gate;
        return 1;
      });
      return ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    };
    const h = (harness = await start(dbos));
    const id = await submit(h);
    await expect.poll(() => stepStarted).toBe(true);

    const closing = timedClose(h);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dbos.deactivations).toBe(1);
    expect(dbos.shutdowns).toBe(0);

    release();
    expect(await closing).toBeLessThan(5_000);
    expect(dbos.shutdowns).toBe(1);
    // The step ended and saved its value. The run then reached its wait before DBOS stopped.
    expect(dbos.steps.map((s) => s.name)).toContain('work#1');
    expect(dbos.recvs.map((r) => r.workflowID)).toEqual([id]);
  });

  it('stops DBOS after runtime.shutdownGrace when a step does not end', async () => {
    const dbos = new FakeDbos();
    let stepStarted = false;
    script = async (ctx) =>
      ctx.step('work', async () => {
        stepStarted = true;
        await new Promise(() => {});
      });
    const h = (harness = await start(dbos, { shutdownGrace: '300ms' }));
    await submit(h);
    await expect.poll(() => stepStarted).toBe(true);

    const ms = await timedClose(h);
    expect(ms).toBeGreaterThanOrEqual(290);
    expect(ms).toBeLessThan(5_000);
    expect(dbos.shutdowns).toBe(1);
  });

  it('ends at once when a run sleeps in a retry backoff', async () => {
    const dbos = new FakeDbos();
    dbos.sleepGate = new Promise(() => {});
    script = async (ctx) =>
      ctx.step('load', async () => {
        throw new ZelkovaError('source_unavailable', 'The CRM is down.');
      }, { retry: { attempts: 3, initial: '1h' } });
    const h = (harness = await start(dbos));
    await submit(h);
    await expect.poll(() => dbos.sleeps.length).toBe(1);

    expect(await timedClose(h)).toBeLessThan(5_000);
    expect(dbos.shutdowns).toBe(1);
  });

  it('counts a run with two sleeps at once as one run, and still waits for a step of a different run', async () => {
    const dbos = new FakeDbos();
    dbos.sleepGate = new Promise(() => {});
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stepStarted = false;
    let calls = 0;
    script = async (ctx) => {
      calls += 1;
      if (calls === 1) {
        // Two steps at once, and each one sleeps in its retry backoff.
        const failing = async (): Promise<never> => {
          throw new ZelkovaError('source_unavailable', 'The CRM is down.');
        };
        return Promise.all([
          ctx.step('one', failing, { retry: { attempts: 3, initial: '1h' } }),
          ctx.step('two', failing, { retry: { attempts: 3, initial: '1h' } }),
        ]);
      }
      return ctx.step('work', async () => {
        stepStarted = true;
        await gate;
        return 1;
      });
    };
    const h = (harness = await start(dbos));
    await submit(h);
    await expect.poll(() => dbos.sleeps.length).toBe(2);
    await submit(h);
    await expect.poll(() => stepStarted).toBe(true);

    const closing = timedClose(h);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dbos.shutdowns).toBe(0);
    release();
    expect(await closing).toBeLessThan(5_000);
    expect(dbos.shutdowns).toBe(1);
  });

  it('waits for a step of a run whose other branch sleeps in a retry backoff', async () => {
    const dbos = new FakeDbos();
    dbos.sleepGate = new Promise(() => {});
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stepStarted = false;
    script = async (ctx) =>
      Promise.all([
        ctx.step('load', async () => {
          throw new ZelkovaError('source_unavailable', 'The CRM is down.');
        }, { retry: { attempts: 3, initial: '1h' } }),
        ctx.step('work', async () => {
          stepStarted = true;
          await gate;
          return 1;
        }),
      ]);
    const h = (harness = await start(dbos));
    await submit(h);
    await expect.poll(() => stepStarted && dbos.sleeps.length === 1).toBe(true);

    const closing = timedClose(h);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dbos.shutdowns).toBe(0);
    release();
    expect(await closing).toBeLessThan(5_000);
    expect(dbos.steps.map((s) => s.name)).toContain('work#1');
  });

  it('stops a run that gets its place of the instance limit when the drain ends', async () => {
    const dbos = new FakeDbos();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stepStarted = false;
    script = async (ctx) =>
      ctx.step('work', async () => {
        stepStarted = true;
        await gate;
        return 1;
      });
    const h = (harness = await start(dbos, { maxRunning: 1 }));
    const first = await submit(h);
    await expect.poll(() => stepStarted).toBe(true);
    // The second run waits for the place that the first run holds.
    const second = await submit(h);
    await expect.poll(() => dbos.started.length).toBe(2);

    const closing = timedClose(h);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    expect(await closing).toBeLessThan(5_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The first run ended in the drain. The second run got the place after the drain ended, so it stopped there.
    expect(dbos.steps.filter((s) => s.workflowID === first).map((s) => s.name)).toEqual(['$start', 'work#1', '$finish']);
    expect(dbos.steps.filter((s) => s.workflowID === second)).toEqual([]);
  });

  it('starts no run that gets its place of the instance limit during the drain', async () => {
    const dbos = new FakeDbos();
    const gates = new Map<string, () => void>();
    script = async (ctx) =>
      ctx.step('work', async () => {
        await new Promise<void>((resolve) => gates.set(ctx.runId, resolve));
        return 1;
      });
    const h = (harness = await start(dbos, { maxRunning: 2 }));
    const short = await submit(h);
    const long = await submit(h);
    await expect.poll(() => gates.size).toBe(2);
    // The third run waits for a place.
    const queued = await submit(h);
    await expect.poll(() => dbos.started.length).toBe(3);

    const closing = timedClose(h);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // One run ends during the drain. Its place goes to the third run, which stops there.
    gates.get(short)!();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dbos.steps.filter((s) => s.workflowID === queued)).toEqual([]);
    gates.get(long)!();
    expect(await closing).toBeLessThan(5_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dbos.steps.filter((s) => s.workflowID === queued)).toEqual([]);
  });

  it('starts no step in a run that wakes after the drain ended', async () => {
    const dbos = new FakeDbos();
    script = async (ctx) => {
      const ok = await ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
      return ctx.step('send', async () => ok);
    };
    const h = (harness = await start(dbos));
    const id = await submit(h);
    await expect.poll(() => statusOf(h, id)).toBe('waiting');

    // The runtime stops, and the store stays open. Then a message wakes the run.
    await h.runtime.close();
    const steps = dbos.steps.map((s) => s.name);
    await dbos.send(id, null, dbos.recvs[0]!.topic);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The run stopped where it woke. Another instance resumes it after stopped_at.
    expect(dbos.steps.map((s) => s.name)).toEqual(steps);
    expect(await statusOf(h, id)).toBe('waiting');
  });

  it('does not wait for a run in the queue for a place of the instance limit', async () => {
    const dbos = new FakeDbos();
    script = async (ctx) => ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    const h = (harness = await start(dbos, { maxRunning: 1 }));
    const first = await submit(h);
    await expect.poll(() => statusOf(h, first)).toBe('waiting');
    // The fake starts each workflow at once. The second run then waits for the place that the first run holds.
    const second = await submit(h);
    await expect.poll(() => dbos.started.length).toBe(2);
    expect(await statusOf(h, second)).toBe('queued');

    expect(await timedClose(h)).toBeLessThan(5_000);
    expect(dbos.shutdowns).toBe(1);
  });
});
