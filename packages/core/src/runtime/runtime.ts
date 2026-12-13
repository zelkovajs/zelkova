import { createIdGenerator, hasIdPrefix, standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { AccountId, Clock, IdGenerator, Metrics, OutputLine, RunId, Timer } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { Listener, StoreConnection, SystemStore } from '../store/index.js';

import type { Executor, ExecutorFactory } from './executor.js';
import { startInstanceRow } from './instances.js';
import type { InstanceInfo, InstanceRow } from './instances.js';
import { RUN_STATUSES, runtimeContribution } from './migrations.js';
import type { RunStatus } from './migrations.js';
import { RUNS_CHANNEL, createRunRecords } from './records.js';
import { readOldestQueuedSeconds } from './stats.js';
import type { RunRecords } from './records.js';
import type { WorkflowRegistry } from './registry.js';
import { createRouter } from './router.js';
import { createRelogins } from './relogins.js';
import { ACCOUNT_SUSPENDED_REASON, createRunService } from './runs.js';
import { resolveRuntimeSettings } from './settings.js';
import type { RuntimeSettingsInput } from './settings.js';
import {
  cancelOldVersionsTask,
  deleteOldInstancesTask,
  enqueueQueuedRunsTask,
  failEndedRunsTask,
  recoverInstancesTask,
  startSweeper,
  wakeWaitingRunsTask,
} from './sweeper.js';
import type { Sweeper, SweeperTask } from './sweeper.js';
import type { ReloginRuleSource, RuntimeModule } from './types.js';

const LISTEN_RETRY_MS = 5_000;
const STATUSES: ReadonlySet<string> = new Set(RUN_STATUSES);

export interface RuntimeOptions {
  store: SystemStore;
  /** The connection of the store. The runtime listens on `zelkova_runs_changed` through it. */
  connection: Pick<StoreConnection, 'listen'>;
  logger: Logger;
  access: AccessManagement;
  /** The value of `defineWorkflows`. */
  workflows: WorkflowRegistry;
  /** Makes the engine that executes the runs. Issue #15 supplies the DBOS executor. */
  executor: ExecutorFactory;
  /** The `runtime` and `router` settings of the configuration. */
  settings?: RuntimeSettingsInput;
  /** `server.publicUrl`, for the link to the login view of a re-login wait. The default is no host: the link starts with `/`. */
  publicUrl?: string;
  /**
   * The rule source of the re-login waits, from the browser module. The runtime sets it
   * before the executor starts, so a run that the engine recovers at its start sees it.
   */
  reloginRule?: ReloginRuleSource;
  clock?: Clock;
  /** Makes the run IDs. The default takes the ULID time from the clock. */
  ids?: IdGenerator;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
  /** Receives the finished runs and the step retries of this instance. The default records nothing. */
  metrics?: Pick<Metrics, 'runFinished' | 'stepRetried'>;
  /**
   * The instance that this runtime runs as. With it, the runtime writes the row of the
   * instance in `instances`, starts the heartbeat, and runs sweeper tasks 1 and 6. Task 6
   * deletes the rows of old instances. Without it, the runtime writes no row, and the
   * sweeper runs only tasks 2 to 5.
   */
  instance?: InstanceInfo;
  /**
   * The clock of the heartbeat and the sweeper. The default is `clock`. The testing
   * module gives the system clock, because its test clock moves only for the runs.
   */
  instanceClock?: Clock;
}

/** The numbers of the run gauges: all instances share them, because they come from the `runs` table. */
export interface RunGauges {
  queued: number;
  running: number;
  waiting: number;
  /** The age of the oldest queued run in seconds, or 0 if no run waits in the queue. */
  oldestQueuedSeconds: number;
}

/** A runtime that `createRuntime` started. */
export interface RunningRuntime extends RuntimeModule {
  /** The run record, for the executor and for tests. */
  records: RunRecords;
  /** Returns true while the listener on `zelkova_runs_changed` is connected. */
  listening(): boolean;
  /** Reads the unfinished runs for the metrics `zelkova.runs` and `zelkova.queue.oldest_seconds`. */
  gauges(): Promise<RunGauges>;
  /**
   * Cancels each unfinished run of the account with the reason `account-suspended`. The
   * application calls it when identity emits `account.suspended`.
   * @returns the number of runs that this call cancelled.
   */
  cancelRunsOf(accountId: AccountId): Promise<number>;
  /** Runs one pass of the sweeper now, for tests. The timer runs a pass every `runtime.sweepInterval`. */
  sweep(): Promise<void>;
  /**
   * Stops the sweeper and the listener. Then it stops the executor, which gives the runs
   * up to `runtime.shutdownGrace` to wait, sleep or end. Last, it stops the heartbeat and
   * sets `stopped_at`. The heartbeat continues during the drain, so no other instance
   * finds this instance lost and recovers its runs then.
   */
  close(): Promise<void>;
}

/**
 * Starts the runtime: the router, the run service and the executor. Run the startup
 * checks first with `defineWorkflows`.
 */
export async function createRuntime(options: RuntimeOptions): Promise<RunningRuntime> {
  const settings = resolveRuntimeSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createIdGenerator(clock);
  const out = options.out ?? standardOutput;
  const { store, logger, access, workflows } = options;

  const records = createRunRecords({ store, logger, clock, ...(options.metrics !== undefined ? { metrics: options.metrics } : {}) });

  // Each committed status change arrives as a notification, on every instance.
  const subscribers = new Set<(id: RunId, status: RunStatus) => void>();
  const subscribe = (listener: (id: RunId, status: RunStatus) => void): (() => void) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  };
  const onNotify = (payload: string): void => {
    const at = payload.lastIndexOf(':');
    const id = payload.slice(0, at);
    const status = payload.slice(at + 1);
    if (at < 0 || !hasIdPrefix(id, 'run') || !STATUSES.has(status)) return;
    for (const subscriber of [...subscribers]) subscriber(id, status as RunStatus);
  };

  let listener: Listener | null = null;
  let retry: Timer | null = null;
  let closed = false;
  const startListener = async (): Promise<void> => {
    retry = null;
    if (closed) return;
    try {
      const started = await options.connection.listen(RUNS_CHANNEL, {
        onNotify,
        onLost: () => {
          listener = null;
          writeLine(out, 'runtime', 'warn', 'The run listener lost its connection. The runtime tries again.');
          scheduleListener();
        },
      });
      if (closed) {
        await started.close();
        return;
      }
      listener = started;
    } catch {
      writeLine(out, 'runtime', 'warn', 'The run listener cannot connect. The runtime tries again.');
      scheduleListener();
    }
  };
  const scheduleListener = (): void => {
    if (closed || retry !== null) return;
    retry = clock.setTimeout(() => void startListener(), LISTEN_RETRY_MS);
  };
  await startListener();

  let executor: Executor | null = null;
  const send = async (runId: RunId, topic: string): Promise<void> => {
    if (executor?.send === undefined) return;
    await executor.send(runId, topic);
  };
  const publicUrl = (options.publicUrl ?? '').replace(/\/+$/, '');
  const relogins = createRelogins({ store, logger, clock, send, out });
  if (options.reloginRule !== undefined) relogins.setRuleSource(options.reloginRule);
  const router = createRouter({
    store,
    records,
    workflows,
    access,
    logger,
    executor: () => {
      if (executor === null) throw new Error('The executor did not start.');
      return executor;
    },
    settings,
    clock,
    ids,
    out,
  });
  const runs = createRunService({
    store,
    records,
    access,
    clock,
    subscribe,
    logger,
    out,
    publicUrl,
    send,
    steps: async (runId) => (executor?.steps === undefined ? [] : executor.steps(runId)),
    cancel: (runId) => executor?.cancel?.(runId) ?? Promise.resolve(),
    retentionMs: (run) => workflows.get(run.workflow)?.retentionMs ?? settings.defaultRetentionMs,
    instanceTimeoutMs: settings.instanceTimeoutMs,
  });

  // The row exists before DBOS launches. DBOS recovers the runs of this ID at the launch.
  const instanceClock = options.instanceClock ?? clock;
  let row: InstanceRow | null = null;
  try {
    if (options.instance !== undefined) {
      row = await startInstanceRow({
        store,
        instance: options.instance,
        heartbeatMs: settings.heartbeatMs,
        clock: instanceClock,
        out,
        // Before the engine starts, the instance executes no run.
        status: () => ({ running: executor?.running?.() ?? 0, logger: logger.health() }),
      });
    }
    executor = await options.executor({
      workflows,
      records,
      access,
      logger,
      store,
      clock,
      settings,
      subscribe,
      relogins: { rule: relogins.source, publicUrl },
      ...(options.metrics !== undefined ? { metrics: options.metrics } : {}),
    });
  } catch (error) {
    closed = true;
    // The closures above set these variables, so TypeScript cannot narrow them here.
    (retry as Timer | null)?.cancel();
    await (listener as Listener | null)?.close();
    // The engine can have launched and recovered runs. Another instance then recovers them.
    await (row as InstanceRow | null)?.markStopped().catch(() => {});
    throw error;
  }

  const current = (): Executor => executor!;
  const tasks: SweeperTask[] = [];
  if (options.instance !== undefined && executor.recover !== undefined) {
    tasks.push(recoverInstancesTask({ store, executor: current, self: options.instance.id, instanceTimeoutMs: settings.instanceTimeoutMs, out }));
  }
  if (executor.known !== undefined) {
    tasks.push(enqueueQueuedRunsTask({ store, workflows, executor: current, clock, out }));
  }
  if (executor.send !== undefined) {
    tasks.push(wakeWaitingRunsTask({ store, executor: current, clock, out }));
  }
  tasks.push(cancelOldVersionsTask({ store, workflows, runs, out }));
  if (executor.ended !== undefined) {
    tasks.push(failEndedRunsTask({ store, records, workflows, executor: current, settings, clock, out }));
  }
  if (options.instance !== undefined) {
    tasks.push(deleteOldInstancesTask({ store, self: options.instance.id, recovers: executor.recover !== undefined, out }));
  }
  const sweeper: Sweeper = startSweeper({ tasks, intervalMs: settings.sweepIntervalMs, clock: instanceClock, out });

  return {
    router,
    runs,
    store: runtimeContribution,
    relogins: { setRuleSource: relogins.setRuleSource, answer: relogins.answer, wake: relogins.wake },
    cancelRunsOf: (accountId) => runs.cancelAccount(accountId, ACCOUNT_SUSPENDED_REASON),
    records,
    listening: () => listener !== null,
    gauges: () => readRunGauges(store, clock),
    sweep: () => sweeper.sweep(),
    async close() {
      closed = true;
      await sweeper.stop();
      retry?.cancel();
      const open = listener;
      listener = null;
      await open?.close();
      try {
        await executor?.close?.({ graceMs: settings.shutdownGraceMs });
      } finally {
        // The heartbeat continued during the drain (#647). It stops here, after the engine
        // stopped or failed to stop. The process then ends, so another instance recovers the
        // remaining runs at its next sweep, not after runtime.instanceTimeout.
        await row?.markStopped();
      }
    },
  };
}

/** Counts the unfinished runs by status. The partial index `runs_unfinished` serves both queries. */
async function readRunGauges(store: Pick<SystemStore, 'db'>, clock: Clock): Promise<RunGauges> {
  const counts = await store.db
    .selectFrom('runs')
    .select(['status', (eb) => eb.fn.countAll<string>().as('n')])
    .where('status', 'in', ['queued', 'running', 'waiting'])
    .groupBy('status')
    .execute();
  const gauges: RunGauges = { queued: 0, running: 0, waiting: 0, oldestQueuedSeconds: 0 };
  for (const row of counts) gauges[row.status as 'queued' | 'running' | 'waiting'] = Number(row.n);
  if (gauges.queued > 0) gauges.oldestQueuedSeconds = (await readOldestQueuedSeconds(store, clock)) ?? 0;
  return gauges;
}
