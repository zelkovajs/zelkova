import { createIdGenerator, hasIdPrefix, standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { Clock, IdGenerator, Metrics, OutputLine, RunId, Timer } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { Listener, StoreConnection, SystemStore } from '../store/index.js';

import type { Executor, ExecutorFactory } from './executor.js';
import { RUN_STATUSES, runtimeContribution } from './migrations.js';
import type { RunStatus } from './migrations.js';
import { RUNS_CHANNEL, createRunRecords } from './records.js';
import type { RunRecords } from './records.js';
import type { WorkflowRegistry } from './registry.js';
import { createRouter } from './router.js';
import { createRunService } from './runs.js';
import { resolveRuntimeSettings } from './settings.js';
import type { RuntimeSettingsInput } from './settings.js';
import type { RuntimeModule } from './types.js';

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
  clock?: Clock;
  /** Makes the run IDs. The default takes the ULID time from the clock. */
  ids?: IdGenerator;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
  /** Receives the finished runs and the step retries of this instance. The default records nothing. */
  metrics?: Pick<Metrics, 'runFinished' | 'stepRetried'>;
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
  /** Stops the listener and the executor. */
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
  const runs = createRunService({ store, records, access, clock, subscribe });

  try {
    executor = await options.executor({
      workflows,
      records,
      access,
      logger,
      store,
      clock,
      settings,
      ...(options.metrics !== undefined ? { metrics: options.metrics } : {}),
    });
  } catch (error) {
    closed = true;
    // The closures above set these variables, so TypeScript cannot narrow them here.
    (retry as Timer | null)?.cancel();
    await (listener as Listener | null)?.close();
    throw error;
  }

  return {
    router,
    runs,
    store: runtimeContribution,
    records,
    listening: () => listener !== null,
    gauges: () => readRunGauges(store, clock),
    async close() {
      closed = true;
      retry?.cancel();
      const current = listener;
      listener = null;
      await current?.close();
      await executor?.close?.();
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
  if (gauges.queued > 0) {
    // A run ID is a ULID, so the smallest queued ID is the oldest queued run.
    const oldest = await store.db
      .selectFrom('runs')
      .select('created_at')
      .where('status', '=', 'queued')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    if (oldest !== undefined) {
      gauges.oldestQueuedSeconds = Math.max(0, (clock.now().getTime() - new Date(oldest.created_at).getTime()) / 1_000);
    }
  }
  return gauges;
}
