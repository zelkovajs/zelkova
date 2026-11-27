import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createIdGenerator, systemClock } from '@zelkovajs/contracts';
import type { Clock, RequestId, Timer } from '@zelkovajs/contracts';
import { dbosExecutor } from '@zelkovajs/runtime';
import type { DbosApi, DbosConfigUsed, DbosRunInput, ExecutorFactory } from '@zelkovajs/runtime';
import { advisoryLockKey } from '@zelkovajs/store';

// The testing module (issue #23) will own the PGlite connection, as in `./support/app.js`.
import { endAdvisoryLockSession } from '../../store/test/support/pglite.js';
import { INSTANCE_LOCK_CHECK_MS } from '../src/application.js';
import { StartupError, Workflow, Zelkova, ZelkovaModule } from '../src/index.js';
import type { ExecutorDeps, StartedApplication, WorkflowContext } from '../src/index.js';
import { instanceIdOf } from '../src/instance-id.js';
import { BASE_CONFIG, configFile, migrated, newDatabase, newProject, testOptions } from './support/app.js';
import type { Database, Project } from './support/app.js';

const ids = createIdGenerator(systemClock);

type DbosWorkflow = (input: DbosRunInput) => Promise<void>;

/** One DBOS workflow in the fake system database. */
interface SavedWorkflow {
  workflowID: string;
  name: string;
  executorID: string;
  status: 'PENDING' | 'SUCCESS' | 'ERROR';
  input: DbosRunInput;
}

/**
 * The DBOS tables of the fake. The tables stay when a process stops, so each
 * `FakeDbos` that a test makes for one restart shares one `FakeSystemDatabase`.
 */
class FakeSystemDatabase {
  workflows = new Map<string, SavedWorkflow>();
  /** Each step output, by `<workflow ID>/<step name>`. */
  outputs = new Map<string, unknown>();
}

/**
 * A fake of the static DBOS class in one process. As DBOS 5.7 does, `launch`
 * recovers each `PENDING` workflow of its own executor ID, and a recovered workflow
 * gets each saved step output back. DBOS does not run on PGlite (decision 0001).
 */
class FakeDbos implements DbosApi {
  config: DbosConfigUsed | undefined;
  recovered: string[] = [];
  runs: Promise<void>[] = [];
  private readonly registered = new Map<string, DbosWorkflow>();
  private current: string | undefined;

  constructor(private readonly system: FakeSystemDatabase) {}

  setConfig(config: DbosConfigUsed): void {
    this.config = config;
  }
  async launch(): Promise<void> {
    for (const saved of this.system.workflows.values()) {
      if (saved.status !== 'PENDING' || saved.executorID !== this.config!.executorID) continue;
      this.recovered.push(saved.workflowID);
      this.execute(saved);
    }
  }
  async shutdown(): Promise<void> {}
  registerWorkflow(fn: DbosWorkflow, config: { name: string }): DbosWorkflow {
    this.registered.set(config.name, fn);
    return fn;
  }
  async registerQueue(): Promise<unknown> {
    return undefined;
  }
  startWorkflow(_fn: DbosWorkflow, params: { workflowID: string; queueName: string }) {
    return async (input: DbosRunInput): Promise<unknown> => {
      if (this.system.workflows.has(params.workflowID)) return undefined;
      const saved: SavedWorkflow = {
        workflowID: params.workflowID,
        name: params.queueName,
        executorID: this.config!.executorID,
        status: 'PENDING',
        input,
      };
      this.system.workflows.set(saved.workflowID, saved);
      this.execute(saved);
      return undefined;
    };
  }
  async runStep<T>(fn: () => Promise<T>, config: { name: string }): Promise<T> {
    const key = `${this.current!}/${config.name}`;
    if (this.system.outputs.has(key)) return this.system.outputs.get(key) as T;
    const output = await fn();
    this.system.outputs.set(key, output);
    return output;
  }
  async sleep(): Promise<void> {}
  async migrate(): Promise<void> {}

  private execute(saved: SavedWorkflow): void {
    const fn = this.registered.get(saved.name)!;
    this.runs.push(
      (async () => {
        await Promise.resolve();
        this.current = saved.workflowID;
        try {
          await fn(saved.input);
          saved.status = 'SUCCESS';
        } catch {
          saved.status = 'ERROR';
        }
      })(),
    );
  }
}

/** Each call of the step `slow`. The first call never returns, as if the process stopped in the step. */
const calls: string[] = [];
let blockFirstCall = true;

@Workflow({ name: 'slow-report', description: 'Runs three steps.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class SlowReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    await ctx.step('a', async () => {
      calls.push('a');
      return 1;
    });
    await ctx.step('b', async () => {
      calls.push('b');
      if (blockFirstCall) {
        blockFirstCall = false;
        await new Promise(() => {});
      }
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

let db: Database;
let made: Project;
const apps: StartedApplication[] = [];

const HOOK_TIMEOUT_MS = 30_000;

beforeEach(async () => {
  db = await newDatabase();
  made = await newProject({ 'zelkova.config.ts': configFile(BASE_CONFIG) });
  calls.length = 0;
  blockFirstCall = true;
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  await made.remove();
  await db.close();
}, HOOK_TIMEOUT_MS);

/** The options of `Zelkova.create` with the DBOS executor on a fake DBOS. */
function dbosOptions(dbos: FakeDbos, env: Record<string, string> = {}) {
  return {
    ...testOptions(db, made.dir, env),
    executor: (deps: ExecutorDeps): ExecutorFactory =>
      dbosExecutor({
        instanceId: deps.instanceId,
        databaseUrl: 'postgres://db/zelkova',
        instantiate: deps.instantiate,
        tools: deps.tools,
        out: () => {},
        dbos,
      }),
  };
}

describe('the instance ID', () => {
  it('is ZELKOVA_INSTANCE_ID when the variable is set', () => {
    expect(instanceIdOf('/srv/app', { ZELKOVA_INSTANCE_ID: 'worker-1' }, 'host-a')).toBe('worker-1');
  });

  it('stays the same for one project on one host, and differs for another project or host', () => {
    const first = instanceIdOf('/srv/app', {}, 'host-a');
    expect(first).toMatch(/^host-a-[0-9a-f]{8}$/);
    expect(instanceIdOf('/srv/app', {}, 'host-a')).toBe(first);
    expect(instanceIdOf('/srv/other', {}, 'host-a')).not.toBe(first);
    expect(instanceIdOf('/srv/app', {}, 'host-b')).not.toBe(first);
  });

  it('replaces each character of the host name that the ID does not permit', () => {
    expect(instanceIdOf('/srv/app', {}, 'my host_1')).toMatch(/^my-host-1-[0-9a-f]{8}$/);
  });

  it('stops startup when ZELKOVA_INSTANCE_ID holds a bad value', async () => {
    const error = await Zelkova.create(SlowModule, testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: 'two words' })).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).message).toContain('ZELKOVA_INSTANCE_ID');
  });
});

describe('a restart after a crash', () => {
  it('recovers the runs of the instance before the crash', async () => {
    await migrated(db, made.dir);
    const system = new FakeSystemDatabase();

    // The first process starts a run. The run stops in step `b`, as if the process stopped there.
    const before = new FakeDbos(system);
    const first = await Zelkova.create(SlowModule, dbosOptions(before));
    await first.start();
    const alice = ids('acc');
    await db.pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
      [alice],
    );
    await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
    const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
    const modules = first.modules()!;
    const { run } = await modules.access.scope(() =>
      modules.runtime.router.submit({
        requestId: ids('req') as RequestId,
        receivedAt: new Date().toISOString(),
        trigger: 'api',
        caller,
        workflow: 'slow-report',
        input: {},
      }),
    );
    await expect.poll(() => calls).toEqual(['a', 'b']);
    // The fake DBOS of the first process does nothing more, as after a crash.
    await first.stop();
    expect(system.workflows.get(run.id)?.status).toBe('PENDING');
    const { rows } = await db.pg.query<{ status: string }>('select status from runs where id = $1', [run.id]);
    expect(rows[0]?.status).toBe('running');

    // The second process starts in the same project on the same host.
    const after = new FakeDbos(system);
    const second = await Zelkova.create(SlowModule, dbosOptions(after));
    apps.push(second);
    await second.start();

    expect(after.config?.executorID).toBe(before.config?.executorID);
    expect(after.recovered).toEqual([run.id]);
    await Promise.all(after.runs);
    expect(system.workflows.get(run.id)?.status).toBe('SUCCESS');
    // Step `a` returns its saved output. Only step `b`, which did not end, runs again.
    expect(calls).toEqual(['a', 'b', 'b', 'c']);
    const later = second.modules()!;
    const view = await later.access.scope(() => later.runtime.runs.get(caller, run.id));
    expect(view.status).toBe('succeeded');
    expect(view.result).toBe('done');
  });

  it('recovers nothing for an instance with another ZELKOVA_INSTANCE_ID', async () => {
    await migrated(db, made.dir);
    const system = new FakeSystemDatabase();
    system.workflows.set('run_old', {
      workflowID: 'run_old',
      name: 'slow-report@1',
      executorID: 'old-instance',
      status: 'PENDING',
      input: { runId: 'run_old' as DbosRunInput['runId'] },
    });
    const dbos = new FakeDbos(system);
    const app = await Zelkova.create(SlowModule, dbosOptions(dbos, { ZELKOVA_INSTANCE_ID: 'new-instance' }));
    apps.push(app);
    await app.start();
    expect(dbos.config?.executorID).toBe('new-instance');
    expect(dbos.recovered).toEqual([]);
  });
});

describe('two instances with one instance ID', () => {
  it('acceptance 35: the second instance on one database stops at step 4 with the exit code 2 and names the ID', async () => {
    await migrated(db, made.dir);
    const env = { ZELKOVA_INSTANCE_ID: 'worker-1' };
    const first = await Zelkova.create(SlowModule, testOptions(db, made.dir, env));
    apps.push(first);
    await first.start();

    const second = await Zelkova.create(SlowModule, testOptions(db, made.dir, env));
    const error = await second.start().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).exitCode).toBe(2);
    expect((error as StartupError).step).toBe(4);
    expect((error as StartupError).message).toContain('"worker-1"');
    expect((error as StartupError).message).toContain('ZELKOVA_INSTANCE_ID');
    expect(second.modules()).toBeNull();
    // The first instance keeps its lock and keeps running.
    expect(first.modules()).not.toBeNull();
  });

  it('lets an instance with a different ID start beside the first', async () => {
    await migrated(db, made.dir);
    const first = await Zelkova.create(SlowModule, testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: 'worker-1' }));
    apps.push(first);
    await first.start();
    const other = await Zelkova.create(SlowModule, testOptions(db, made.dir, { ZELKOVA_INSTANCE_ID: 'worker-2' }));
    apps.push(other);
    await expect(other.start()).resolves.toBeUndefined();
  });

  it('releases the lock at shutdown, so the next instance with the ID starts', async () => {
    await migrated(db, made.dir);
    const env = { ZELKOVA_INSTANCE_ID: 'worker-1' };
    const first = await Zelkova.create(SlowModule, testOptions(db, made.dir, env));
    await first.start();
    await first.stop();
    const next = await Zelkova.create(SlowModule, testOptions(db, made.dir, env));
    apps.push(next);
    await expect(next.start()).resolves.toBeUndefined();
  });
});

/** A clock whose timers fire only when the test moves it. A sleep uses the system clock. The lock checks use it. */
class ManualClock implements Clock {
  #now = Date.now();
  readonly #timers = new Set<{ at: number; fire: () => void }>();

  now(): Date {
    return new Date(this.#now);
  }
  setTimeout(callback: () => void, ms: number): Timer {
    const timer = { at: this.#now + ms, fire: callback };
    this.#timers.add(timer);
    return { cancel: () => this.#timers.delete(timer) };
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return systemClock.sleep(ms, signal);
  }
  /** Moves the time forward by `ms`, and fires each timer that is due. */
  advance(ms: number): void {
    this.#now += ms;
    for (const timer of [...this.#timers]) {
      if (timer.at > this.#now) continue;
      this.#timers.delete(timer);
      timer.fire();
    }
  }
}

describe('a lost lock of the instance ID', () => {
  const key = advisoryLockKey('zelkova.instance.worker-1');
  const env = { ZELKOVA_INSTANCE_ID: 'worker-1' };

  /** The options of an instance with the ID `worker-1`. Each output line goes into `lines`. */
  const lockOptions = (clock: Clock, lines: string[]) => ({ ...testOptions(db, made.dir, env), instanceLockClock: clock, out: (line: string) => lines.push(line) });

  /** A second instance with the ID `worker-1` that fails at startup, or the error of the start. */
  const startError = async (): Promise<unknown> => {
    const other = await Zelkova.create(SlowModule, testOptions(db, made.dir, env));
    return other.start().then(
      () => {
        apps.push(other);
        return undefined;
      },
      (e: unknown) => e,
    );
  };

  it('takes the lock again at the next check after the server ends the connection of the lock', async () => {
    await migrated(db, made.dir);
    const clock = new ManualClock();
    const lines: string[] = [];
    const first = await Zelkova.create(SlowModule, lockOptions(clock, lines));
    apps.push(first);
    await first.start();

    expect(endAdvisoryLockSession(db.pg, key)).toBe(true);

    clock.advance(INSTANCE_LOCK_CHECK_MS);
    await expect.poll(() => lines.some((line) => line.includes('took the lock of its instance ID again'))).toBe(true);
    expect(lines.filter((line) => line.includes('lost the lock'))).toHaveLength(1);
    expect(first.modules()).not.toBeNull();

    // The instance holds the lock again, so a second instance with the ID stops at step 4.
    const error = await startError();
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).exitCode).toBe(2);
  });

  it('stops the instance and logs an error when a different instance took the lock after the loss', async () => {
    await migrated(db, made.dir);
    const clock = new ManualClock();
    const lines: string[] = [];
    const first = await Zelkova.create(SlowModule, lockOptions(clock, lines));
    apps.push(first);
    await first.start();
    expect(endAdvisoryLockSession(db.pg, key)).toBe(true);

    // Before the next check, a second instance with the ID starts and takes the free lock.
    expect(await startError()).toBeUndefined();

    clock.advance(INSTANCE_LOCK_CHECK_MS);
    await expect.poll(() => first.modules()).toBeNull();
    const stopped = lines.map((line) => JSON.parse(line) as { level: string; msg: string; instance?: string }).find((line) => line.level === 'error');
    expect(stopped?.msg).toContain('A different instance took the lock of the instance ID "worker-1"');
    expect(stopped?.msg).toContain('ZELKOVA_INSTANCE_ID');
    expect(stopped?.instance).toBe('worker-1');

    // The stop of the first instance did not release the lock of the second.
    const error = await startError();
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).exitCode).toBe(2);
  });
});
