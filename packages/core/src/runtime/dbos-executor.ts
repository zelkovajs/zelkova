import { AsyncLocalStorage } from 'node:async_hooks';

import { standardOutput, timerMs } from '../contracts/index.js';
import type { OutputLine, RunId } from '../contracts/index.js';
import type { RetentionTarget, StoreContribution } from '../store/index.js';

import { createRunExecution, queueName } from './execution.js';
import type { Durable, RunExecutionOptions } from './execution.js';
import type { Executor, ExecutorFactory } from './executor.js';
import { createInstanceLimiter } from './limiter.js';
import { RUNS_RETENTION, createIdempotencySecret, runtimeContribution } from './migrations.js';
import { withUpgradeCancel } from './upgrade.js';
import type { RuntimeUpgrade } from './upgrade.js';

/** The DBOS application name of Zelkova. */
export const DBOS_APPLICATION_NAME = 'zelkova';
/**
 * The fixed DBOS application version. DBOS then never blocks a run for its own
 * version check. Zelkova's workflow versions, in the queue names, do that job.
 */
export const DBOS_APPLICATION_VERSION = 'zelkova-v0';

/** The only input that DBOS saves for a run. */
export interface DbosRunInput {
  runId: RunId;
}

type DbosWorkflow = (input: DbosRunInput) => Promise<void>;

/** The configuration that the executor gives to `DBOS.setConfig`. */
export interface DbosConfigUsed {
  name: string;
  systemDatabaseUrl: string;
  executorID: string;
  applicationVersion: string;
  runMigrations: false;
  listenQueues: string[];
  logLevel?: string;
}

/**
 * The part of the static `DBOS` class of `@dbos-inc/dbos-sdk` 5.7 that Zelkova uses.
 * A unit test gives a fake. Production gives the real class through `loadDbos`.
 */
export interface DbosApi {
  setConfig(config: DbosConfigUsed): void;
  launch(): Promise<void>;
  /** Stops the queues at once. Then it waits up to `workflowCompletionTimeoutMS` for the workflows of this process. */
  shutdown(options?: { workflowCompletionTimeoutMS?: number }): Promise<void>;
  /** Stops the queues: DBOS starts no more workflows from them. The workflows that execute continue. */
  deactivateEventReceivers(): Promise<void>;
  registerWorkflow(fn: DbosWorkflow, config: { name: string }): DbosWorkflow;
  registerQueue(name: string, options: { workerConcurrency: number; globalConcurrency?: number }): Promise<unknown>;
  startWorkflow(fn: DbosWorkflow, params: { workflowID: string; queueName: string }): (input: DbosRunInput) => Promise<unknown>;
  runStep<T>(fn: () => Promise<T>, config: { name: string; retriesAllowed: false }): Promise<T>;
  /**
   * True if the error is `DBOSWorkflowConflictError`. DBOS throws it from a call of an
   * execution that a different execution fenced out of its workflow, for example after a
   * recovery.
   */
  isConflict(error: unknown): boolean;
  sleep(ms: number): Promise<void>;
  /** Waits in the workflow for a message on the topic. Returns `null` after `timeoutSeconds` without a message. */
  recv(topic: string, timeoutSeconds: number): Promise<unknown>;
  /** Sends a message to the workflow from outside it. Throws if the workflow does not exist. */
  send(workflowID: string, message: null, topic: string): Promise<void>;
  /**
   * Sets the workflow `CANCELLED`, unless it ended. The workflow stops at its next DBOS
   * call, and a `DBOS.recv` in progress ends. An ID with no workflow changes nothing.
   */
  cancelWorkflow(workflowID: string): Promise<void>;
  migrate(systemDatabaseUrl: string): Promise<void>;
  /**
   * Sets each workflow `CANCELLED` through a `DBOSClient`, as `cancelWorkflow` does. It
   * needs no launched DBOS, so `zelkova migrate` can call it. An ID with no workflow
   * changes nothing.
   */
  cancelWorkflowsAt(systemDatabaseUrl: string, workflowIDs: string[]): Promise<void>;
  /** Deletes the saved state of each workflow. An ID with no workflow changes nothing. */
  deleteWorkflows(workflowIDs: string[]): Promise<void>;
  /**
   * Puts each `PENDING` workflow of each executor ID back in its queue. A live
   * instance that listens to the queue then runs it from its saved steps.
   * @returns one handle for each recovered workflow.
   */
  recoverWorkflows(executorIDs: string[]): Promise<unknown[]>;
  /** The status of each workflow of `workflowIDs` that exists. */
  listWorkflows(input: { workflowIDs: string[]; loadInput: false; loadOutput: false }): Promise<Array<{ workflowID: string; status: string }>>;
  /** The saved steps of the workflow, in the order of their function IDs. `undefined` if the workflow does not exist. */
  listWorkflowSteps(workflowID: string): Promise<
    Array<{ name: string; output: unknown; startedAtEpochMs?: number; completedAtEpochMs?: number }> | undefined
  >;
}

/**
 * The longest time of one `DBOS.recv` at a wait, in seconds. After it, the run reads its
 * wait again and calls `DBOS.recv` again. So a message that an instance did not send,
 * because it stopped after the answer, delays the run by one hour at most.
 */
export const RECV_TIMEOUT_SECONDS = 3_600;

/**
 * The timeout of one `DBOS.recv`, in whole seconds: the time until the timeout of the
 * wait, at most `RECV_TIMEOUT_SECONDS`, and at least 1 second.
 */
export function recvTimeoutSeconds(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return RECV_TIMEOUT_SECONDS;
  return Math.min(RECV_TIMEOUT_SECONDS, Math.max(1, Math.ceil(timeoutMs / 1_000)));
}

/** The DBOS statuses of a workflow that ended. Sweeper task 5 fails a run whose workflow has one of them. */
export const DBOS_ENDED_STATUSES: ReadonlySet<string> = new Set(['ERROR', 'SUCCESS', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']);

/** Loads the real DBOS class. The import waits until the first call, so code that never uses DBOS never loads it. */
export async function loadDbos(): Promise<DbosApi> {
  const { DBOS, DBOSWorkflowConflictError } = await import('@dbos-inc/dbos-sdk');
  return {
    setConfig: (config) => DBOS.setConfig(config),
    launch: () => DBOS.launch(),
    shutdown: (options) => DBOS.shutdown(options),
    deactivateEventReceivers: () => DBOS.deactivateEventReceivers(),
    registerWorkflow: (fn, config) => DBOS.registerWorkflow(fn, config),
    registerQueue: (name, options) => DBOS.registerQueue(name, options),
    startWorkflow: (fn, params) => DBOS.startWorkflow(fn, params),
    runStep: (fn, config) => DBOS.runStep(fn, config),
    isConflict: (error) => error instanceof DBOSWorkflowConflictError,
    sleep: (ms) => DBOS.sleep(ms),
    recv: (topic, timeoutSeconds) => DBOS.recv(topic, timeoutSeconds),
    send: (workflowID, message, topic) => DBOS.send(workflowID, message, topic),
    cancelWorkflow: async (workflowID) => {
      await DBOS.cancelWorkflow(workflowID);
    },
    migrate: (url) => DBOS.migrate(url),
    cancelWorkflowsAt: async (url, ids) => {
      const { DBOSClient } = await import('@dbos-inc/dbos-sdk');
      const client = await DBOSClient.create({ systemDatabaseUrl: url });
      try {
        await client.cancelWorkflows(ids);
      } finally {
        await client.destroy();
      }
    },
    deleteWorkflows: (ids) => DBOS.deleteWorkflows(ids),
    recoverWorkflows: (ids) => DBOS.recoverWorkflows(ids),
    listWorkflows: (input) => DBOS.listWorkflows(input),
    listWorkflowSteps: (workflowID) => DBOS.listWorkflowSteps(workflowID),
  };
}

/**
 * Counts the runs of this process that execute code, for the shutdown drain of SPECS.md,
 * section "Router and runs", part "Shutdown". A run is busy while it has a step in progress,
 * or while it has no place at a wait, in a durable sleep or in the queue for a place of the
 * instance limit. The code of a run can do several of these at once, for example in
 * `Promise.all`, so each run keeps its own counts.
 */
interface Drain {
  /** Runs `fn` as one run. The engine workflow calls it. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` inside `run` as one step of the run. */
  step<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs `fn` inside `run` as a place at which the run executes no code. With `queue`, the
   * place is the queue for a place of the instance limit. A run that leaves that queue after
   * the drain started stops there, because the instance takes no new runs then.
   */
  idle<T>(fn: () => Promise<T>, queue?: boolean): Promise<T>;
  /** Ends the run inside `run` before its code returns, for example before it gives back its place of the instance limit. */
  leave(): void;
  /**
   * Resolves when no run is busy, or after `ms` real milliseconds. After that, a run that
   * leaves an idle place or starts a step, or a workflow that DBOS starts, stops there. So
   * no step starts while DBOS stops, and another instance resumes the run after `stopped_at`.
   */
  settled(ms: number): Promise<void>;
}

/** A promise that never resolves: the run stops at this point. */
const halt = (): Promise<never> => new Promise<never>(() => {});

interface DrainRun {
  steps: number;
  idle: number;
  ended: boolean;
  /** True while the run adds 1 to the busy count. */
  counted: boolean;
}

function createDrain(): Drain {
  let busy = 0;
  let closing = false;
  let ended = false;
  const waiters: Array<() => void> = [];
  const runs = new AsyncLocalStorage<DrainRun>();
  /** Changes the busy count only when the run becomes busy or idle. */
  const update = (run: DrainRun): void => {
    const counted = !run.ended && (run.steps > 0 || run.idle === 0);
    if (counted === run.counted) return;
    run.counted = counted;
    busy += counted ? 1 : -1;
    // A waiter sets `ended` at once, before any other code of a run continues.
    if (busy === 0) for (const waiter of waiters.splice(0)) waiter();
  };
  return {
    async run(fn) {
      if (ended) await halt();
      const run: DrainRun = { steps: 0, idle: 0, ended: false, counted: false };
      update(run);
      try {
        return await runs.run(run, fn);
      } finally {
        run.ended = true;
        update(run);
      }
    },
    async step(fn) {
      if (ended) await halt();
      const run = runs.getStore()!;
      run.steps += 1;
      update(run);
      try {
        return await fn();
      } finally {
        run.steps -= 1;
        update(run);
      }
    },
    async idle(fn, queue = false) {
      const run = runs.getStore()!;
      run.idle += 1;
      update(run);
      try {
        return await fn();
      } finally {
        // An error also returns to the code of the run, so it stops too.
        if (ended || (queue && closing)) await halt();
        run.idle -= 1;
        update(run);
      }
    },
    leave() {
      const run = runs.getStore()!;
      run.ended = true;
      update(run);
    },
    async settled(ms) {
      closing = true;
      if (busy === 0) {
        ended = true;
        return;
      }
      // A real timer, as DBOS uses for its own drain: a test clock does not move during close.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        const end = (): void => {
          ended = true;
          resolve();
        };
        waiters.push(end);
        timer = setTimeout(end, timerMs(ms));
      });
      clearTimeout(timer);
    },
  };
}

export interface DbosExecutorOptions {
  /** The ID of this instance. DBOS uses it as the executor ID. */
  instanceId: string;
  /** `ZELKOVA_DATABASE_URL`. DBOS keeps its tables in the schema `dbos` of this database. */
  databaseUrl: string;
  /** The DBOS log level. The default is the DBOS default. */
  logLevel?: string;
  instantiate?: RunExecutionOptions['instantiate'];
  tools?: RunExecutionOptions['tools'];
  random?: () => number;
  out?: OutputLine;
  /** The DBOS class. The default loads `@dbos-inc/dbos-sdk`. A unit test gives a fake. */
  dbos?: DbosApi;
}

/**
 * The executor on DBOS Transact 5.7. It registers one DBOS workflow and one queue,
 * both named `<workflow>@<version>`, for each workflow, and listens only to those queues.
 *
 * DBOS is one static class in each process, so a process can run one DBOS executor
 * only. DBOS does not run on PGlite (decision 0001), so the automated tests run the
 * shared wrapper on `memoryExecutor`, and this file on a fake `DbosApi`.
 */
export function dbosExecutor(options: DbosExecutorOptions): ExecutorFactory {
  return async (host) => {
    const dbos = options.dbos ?? (await loadDbos());
    const limiter = createInstanceLimiter(host.settings.maxRunning);
    const drain = createDrain();
    const execution = createRunExecution({
      host,
      limiter: {
        // A run in the queue for a place executes no code, so it does not hold up the drain.
        async acquire() {
          const free = await drain.idle(() => limiter.acquire(), true);
          // The run leaves the drain before the next run gets its place. So a drain that
          // waits only for this run ends first.
          return () => {
            drain.leave();
            free();
          };
        },
        running: () => limiter.running(),
      },
      out: options.out ?? standardOutput,
      ...(options.instantiate !== undefined ? { instantiate: options.instantiate } : {}),
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      ...(options.random !== undefined ? { random: options.random } : {}),
    });
    /**
     * The durable calls of one execution. SPECS.md, "Recovery without Conductor": a
     * different execution can take the workflow, and DBOS then fences this execution out.
     * Its next DBOS call throws `DBOSWorkflowConflictError`. That error aborts `abandoned`,
     * so the wrapper stops at once and changes no run record (#648).
     */
    const durableFor = (fenced: AbortController): Durable => {
      const fence = async <T>(call: () => Promise<T>): Promise<T> => {
        try {
          return await call();
        } catch (error) {
          if (!fenced.signal.aborted && dbos.isConflict(error)) fenced.abort(error);
          throw error;
        }
      };
      return {
        // DBOS's own step retries stay off. The wrapper retries by error code.
        step: (name, fn) => fence(() => drain.step(() => dbos.runStep(fn, { name, retriesAllowed: false }))),
        sleep: (ms) => fence(() => drain.idle(() => dbos.sleep(ms))),
        recv: (topic, timeoutMs) =>
          fence(async () => {
            await drain.idle(() => dbos.recv(topic, recvTimeoutSeconds(timeoutMs)));
          }),
        abandoned: fenced.signal,
      };
    };

    const registered = new Map<string, DbosWorkflow>();
    for (const workflow of host.workflows.all()) {
      const name = queueName(workflow);
      registered.set(
        name,
        dbos.registerWorkflow(
          (input) =>
            drain.run(async () => {
              const fenced = new AbortController();
              await execution.execute(input.runId, durableFor(fenced));
              // DBOS then waits for the outcome that the owner of the workflow records.
              if (fenced.signal.aborted) throw fenced.signal.reason;
              // The wrapper can end a cancelled run before the engine cancel of `runs.cancel`
              // commits. DBOS would then record SUCCESS, and that cancel changes no ended
              // workflow. So the workflow cancels itself, and it ends CANCELLED (#679).
              if ((await host.records.read(input.runId))?.status === 'cancelled') await dbos.cancelWorkflow(input.runId);
            }),
          { name },
        ),
      );
    }

    dbos.setConfig({
      name: DBOS_APPLICATION_NAME,
      systemDatabaseUrl: options.databaseUrl,
      executorID: options.instanceId,
      applicationVersion: DBOS_APPLICATION_VERSION,
      // `zelkova migrate` creates the DBOS tables through `dbosUpgrade`, never the instance startup.
      runMigrations: false,
      listenQueues: [...registered.keys()],
      ...(options.logLevel !== undefined ? { logLevel: options.logLevel } : {}),
    });
    await dbos.launch();
    try {
      for (const workflow of host.workflows.all()) {
        // DBOS refuses a worker limit above the global limit (#678). One instance cannot run
        // more runs of a workflow than its concurrency, so the lower limit changes nothing.
        const { maxRunning } = host.settings;
        const limit = workflow.concurrency;
        await dbos.registerQueue(queueName(workflow), {
          workerConcurrency: limit === undefined ? maxRunning : Math.min(maxRunning, limit),
          ...(limit !== undefined ? { globalConcurrency: limit } : {}),
        });
      }
    } catch (error) {
      await dbos.shutdown();
      throw error;
    }

    const executor: Executor = {
      async enqueue(run) {
        const name = queueName({ name: run.workflow, version: run.version });
        const fn = registered.get(name);
        if (fn === undefined) throw new Error(`DBOS has no workflow ${name}.`);
        // The run ID is the DBOS workflow ID, so a second start returns the first workflow.
        await dbos.startWorkflow(fn, { workflowID: run.runId, queueName: name })({ runId: run.runId });
      },
      async close(closeOptions) {
        try {
          if (closeOptions !== undefined) {
            // The drain of SPECS.md, part "Shutdown": the queues stop first. Each run then
            // continues until it waits, sleeps or ends, for up to runtime.shutdownGrace.
            await dbos.deactivateEventReceivers();
            await drain.settled(closeOptions.graceMs);
          }
        } finally {
          // `DBOS.shutdown` with a timeout waits until each workflow ends, also a workflow at a wait.
          // So it gets no timeout. Another instance recovers each remaining run after stopped_at.
          await dbos.shutdown();
        }
      },
      async recover(instanceIds) {
        return (await dbos.recoverWorkflows(instanceIds)).length;
      },
      async ended(runIds) {
        if (runIds.length === 0) return [];
        const statuses = await dbos.listWorkflows({ workflowIDs: runIds, loadInput: false, loadOutput: false });
        const ended = new Set(statuses.filter((s) => DBOS_ENDED_STATUSES.has(s.status)).map((s) => s.workflowID));
        return runIds.filter((id) => ended.has(id));
      },
      async known(runIds) {
        if (runIds.length === 0) return [];
        const found = new Set((await dbos.listWorkflows({ workflowIDs: runIds, loadInput: false, loadOutput: false })).map((s) => s.workflowID));
        return runIds.filter((id) => found.has(id));
      },
      running: () => limiter.running(),
      // The message holds no answer. It only wakes the run, which reads the answer from `run_waits`.
      send: (runId, topic) => dbos.send(runId, null, topic),
      // The run ID is the DBOS workflow ID. The wrapper reads the run record first at each start, so a late recovery ends at once.
      cancel: (runId) => dbos.cancelWorkflow(runId),
      async steps(runId) {
        const steps = (await dbos.listWorkflowSteps(runId)) ?? [];
        return steps.map((step) => ({
          name: step.name,
          output: step.output,
          ...(step.startedAtEpochMs !== undefined ? { startedAtMs: step.startedAtEpochMs } : {}),
          ...(step.completedAtEpochMs !== undefined ? { completedAtMs: step.completedAtEpochMs } : {}),
        }));
      },
    };
    return executor;
  };
}

/** The upgrade hook for `zelkova migrate`: it creates or upgrades the DBOS tables. */
export function dbosUpgrade(options: { databaseUrl: string; dbos?: DbosApi }): NonNullable<StoreContribution['upgrade']> {
  return async () => {
    const dbos = options.dbos ?? (await loadDbos());
    await dbos.migrate(options.databaseUrl);
  };
}

/**
 * The before-delete hook of the `runs` target for the DBOS executor. The run ID is the
 * DBOS workflow ID, so the hook deletes the saved state and the steps of each run in the
 * batch. `DBOS.deleteWorkflows` is the form of `DBOS.deleteWorkflow` for a list of IDs.
 * If the hook throws, the retention job keeps the runs for its next run.
 */
export function dbosDeleteRuns(options: { dbos?: DbosApi }): NonNullable<RetentionTarget['beforeDelete']> {
  return async (ids) => {
    const dbos = options.dbos ?? (await loadDbos());
    await dbos.deleteWorkflows(ids);
  };
}

/**
 * The contribution of the runtime to the system store, for the DBOS executor. The upgrade
 * hook creates the idempotency secret first, and then it migrates the DBOS tables. With
 * `upgrade`, the hook then cancels each unfinished run of an old workflow version, and
 * its DBOS workflow. The `runs` target deletes the DBOS workflow of each run before it
 * deletes the run.
 */
export function dbosRuntimeContribution(options: {
  databaseUrl: string;
  dbos?: DbosApi;
  upgrade?: RuntimeUpgrade;
  out?: OutputLine;
}): StoreContribution {
  const migrateDbos = dbosUpgrade(options);
  const contribution: StoreContribution = {
    ...runtimeContribution,
    retention: [{ ...RUNS_RETENTION, beforeDelete: dbosDeleteRuns(options) }],
    async upgrade(store) {
      await createIdempotencySecret(store);
      await migrateDbos(store);
    },
  };
  if (options.upgrade === undefined) return contribution;
  return withUpgradeCancel(contribution, {
    ...options.upgrade,
    async cancelEngine(runIds) {
      const dbos = options.dbos ?? (await loadDbos());
      await dbos.cancelWorkflowsAt(options.databaseUrl, [...runIds]);
    },
    ...(options.out !== undefined ? { out: options.out } : {}),
  });
}
