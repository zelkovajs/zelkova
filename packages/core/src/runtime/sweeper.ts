import { sql } from 'kysely';

import { writeLine } from '../contracts/index.js';
import type { Clock, OutputLine, RunId, Timer } from '../contracts/index.js';
import { tryHoldAdvisoryLock } from '../store/index.js';
import type { SystemStore } from '../store/index.js';

import type { Executor } from './executor.js';
import { waitTopic } from './waits.js';
import type { RunRecords } from './records.js';
import type { WorkflowRegistry } from './registry.js';
import type { RunService } from './runs.js';
import type { RuntimeSettings } from './settings.js';
import { UPGRADE_REASON } from './upgrade.js';

/**
 * One task of the sweeper. SPECS.md, section "Router and runs", part "Sweeper", numbers
 * the tasks. Each task must be idempotent, because each instance runs each task.
 */
export interface SweeperTask {
  /** The number and a short name, for the log lines: for example `1 recover-instances`. */
  name: string;
  run(): Promise<void>;
}

/** The sweeper that `startSweeper` started. */
export interface Sweeper {
  /** Runs each task once, in order. A pass that runs already completes first. */
  sweep(): Promise<void>;
  /** Ends the timer. A pass that runs completes first. */
  stop(): Promise<void>;
}

export interface SweeperOptions {
  /** The tasks in the order of the spec. A later task joins the list. */
  tasks: readonly SweeperTask[];
  intervalMs: number;
  clock: Clock;
  out: OutputLine;
}

/**
 * Runs each task every `intervalMs`. A task that fails writes a warning, and the
 * next tasks still run. The next pass tries the failed task again.
 */
export function startSweeper(options: SweeperOptions): Sweeper {
  const { tasks, clock, out } = options;
  let stopped = false;
  let timer: Timer | null = null;
  let current: Promise<void> | null = null;

  const pass = async (): Promise<void> => {
    for (const task of tasks) {
      if (stopped) return;
      try {
        await task.run();
      } catch (error) {
        writeLine(out, 'runtime', 'warn', 'A task of the sweeper failed. The sweeper tries again at its next pass.', {
          task: task.name,
          error: (error as Error).message,
        });
      }
    }
  };
  const sweep = (): Promise<void> => {
    // Two passes never run at the same time on one instance.
    current ??= pass().finally(() => {
      current = null;
    });
    return current;
  };
  const schedule = (): void => {
    if (stopped || tasks.length === 0) return;
    timer = clock.setTimeout(() => {
      timer = null;
      void sweep().then(schedule);
    }, options.intervalMs);
  };
  schedule();

  return {
    sweep,
    async stop() {
      stopped = true;
      timer?.cancel();
      timer = null;
      await current;
    },
  };
}

/** The name of the advisory lock that a sweeper holds while it recovers the instance `id`. */
export function recoverLockName(id: string): string {
  return `zelkova.recover.${id}`;
}

/**
 * Sweeper task 1: recovers the lost and the stopped instances. An instance is lost when
 * its row has no `stopped_at` and its `last_seen_at` is older than
 * `runtime.instanceTimeout`. For each such instance without `recovered_at`, the task
 * takes the advisory lock `zelkova.recover.<id>`. Then it reads the row again, asks the
 * engine to recover the runs of the ID, and sets `recovered_at`.
 *
 * The lock and the second read stop two sweepers from a recovery of one instance twice.
 * A sweeper that does not get the lock skips the instance. The holder recovers it.
 */
export function recoverInstancesTask(options: {
  store: Pick<SystemStore, 'db'>;
  executor: () => Pick<Executor, 'recover'>;
  /** The ID of this instance. The task never recovers its own ID. */
  self: string;
  instanceTimeoutMs: number;
  out: OutputLine;
}): SweeperTask {
  const { store, self, out } = options;
  const { db } = store;
  // The condition uses the time of the database, as the heartbeat does.
  const needsRecovery = sql<boolean>`recovered_at is null and (stopped_at is not null
    or last_seen_at < now() - ${options.instanceTimeoutMs} * interval '1 millisecond')`;

  return {
    name: '1 recover-instances',
    async run() {
      const executor = options.executor();
      if (executor.recover === undefined) return;
      const candidates = await db
        .selectFrom('instances')
        .select('id')
        .where('id', '<>', self)
        .where(needsRecovery)
        .orderBy('id')
        .execute();
      for (const { id } of candidates) {
        const lock = await tryHoldAdvisoryLock(db, recoverLockName(id));
        if (lock === null) continue;
        try {
          // A different sweeper can complete the recovery before this one takes the lock.
          const still = await db.selectFrom('instances').select('stopped_at').where('id', '=', id).where(needsRecovery).executeTakeFirst();
          if (still === undefined) continue;
          const count = await executor.recover([id]);
          await db.updateTable('instances').set({ recovered_at: sql<Date>`now()` }).where('id', '=', id).where('recovered_at', 'is', null).execute();
          writeLine(out, 'runtime', 'info', 'The sweeper recovered the runs of an instance.', {
            instance: id,
            reason: still.stopped_at !== null ? 'stopped' : 'lost',
            runs: count,
          });
        } finally {
          await lock.release();
        }
      }
    },
  };
}

/** Sweeper task 2 enqueues only the queued runs that are older than this time. */
export const UNQUEUED_RUN_AGE_MS = 30_000;
/** Sweeper task 2 asks the engine about this number of runs in one call. */
export const UNQUEUED_RUN_BATCH = 100;

/**
 * Sweeper task 2: enqueues each run that is `queued` for more than 30 seconds and that
 * the engine does not have. This covers an instance that stopped after it recorded a run
 * and before it enqueued the run.
 *
 * The task enqueues only a run of a `workflow@version` that this instance has. An
 * instance of a different version enqueues the other runs, or task 4 cancels them. The
 * run ID is the engine's workflow ID. So two sweepers that enqueue one run at the same
 * time give the engine one workflow, and the run executes once.
 */
export function enqueueQueuedRunsTask(options: {
  store: Pick<SystemStore, 'db'>;
  workflows: Pick<WorkflowRegistry, 'get'>;
  executor: () => Pick<Executor, 'known' | 'enqueue'>;
  clock: Clock;
  out: OutputLine;
}): SweeperTask {
  const { store, workflows, clock, out } = options;
  return {
    name: '2 enqueue-queued-runs',
    async run() {
      const executor = options.executor();
      if (executor.known === undefined) return;
      const cutoff = new Date(clock.now().getTime() - UNQUEUED_RUN_AGE_MS);
      let after = '';
      for (;;) {
        const rows = await store.db
          .selectFrom('runs')
          .select(['id', 'workflow', 'workflow_version'])
          .where('status', '=', 'queued')
          .where('id', '>', after)
          .where('created_at', '<', cutoff)
          .orderBy('id')
          .limit(UNQUEUED_RUN_BATCH)
          .execute();
        if (rows.length === 0) return;
        after = rows[rows.length - 1]!.id;
        const own = rows.filter((row) => workflows.get(row.workflow)?.version === row.workflow_version);
        const known = new Set<string>(own.length === 0 ? [] : await executor.known(own.map((row) => row.id as RunId)));
        for (const row of own) {
          if (known.has(row.id)) continue;
          try {
            await executor.enqueue({ runId: row.id as RunId, workflow: row.workflow, version: row.workflow_version });
            writeLine(out, 'runtime', 'info', 'The sweeper enqueued a queued run that the engine did not have.', { runId: row.id });
          } catch (error) {
            writeLine(out, 'runtime', 'warn', 'The sweeper did not enqueue a queued run. It tries again at its next pass.', {
              runId: row.id,
              error: (error as Error).message,
            });
          }
        }
        if (rows.length < UNQUEUED_RUN_BATCH) return;
      }
    },
  };
}

/** Sweeper task 3 wakes a run whose wait got its answer at least this time ago. */
export const MISSED_WAKE_AGE_MS = 30_000;
/** Sweeper task 3 reads this number of waits in one query. */
export const MISSED_WAKE_BATCH = 100;

/**
 * Sweeper task 3: sends the message of step 5 of "Answering a wait" again to each
 * waiting run that did not take its wait. The wait has no `delivered_at`, and either it
 * got its answer more than 30 seconds ago, or its `timeout_at` has passed.
 *
 * The first case covers an instance that stopped after it recorded an answer and before
 * it sent the message. The second case covers a run whose `recv` did not end at the
 * timeout, for example under a different clock. The run then reads its wait again, and
 * the wait times out.
 *
 * The message only wakes the run. The run reads its wait in a step and closes it with a
 * guarded update. So a second message, from a second sweeper, changes nothing, and the
 * run resumes once. A cancelled or a closed wait does not match.
 */
export function wakeWaitingRunsTask(options: {
  store: Pick<SystemStore, 'db'>;
  executor: () => Pick<Executor, 'send'>;
  clock: Clock;
  out: OutputLine;
}): SweeperTask {
  const { store, clock, out } = options;
  return {
    name: '3 wake-waiting-runs',
    async run() {
      const executor = options.executor();
      if (executor.send === undefined) return;
      const now = clock.now();
      const answeredBefore = new Date(now.getTime() - MISSED_WAKE_AGE_MS);
      let after = '';
      for (;;) {
        const rows = await store.db
          .selectFrom('run_waits')
          .innerJoin('runs', 'runs.id', 'run_waits.run_id')
          .select(['run_waits.id as waitId', 'run_waits.run_id as runId', 'run_waits.status as status'])
          .where('runs.status', '=', 'waiting')
          .where('run_waits.delivered_at', 'is', null)
          .where('run_waits.id', '>', after)
          .where((eb) =>
            eb.or([
              eb.and([eb('run_waits.status', '=', 'answered'), eb('run_waits.answered_at', '<', answeredBefore)]),
              eb.and([eb('run_waits.status', '=', 'open'), eb('run_waits.timeout_at', '<=', now)]),
            ]),
          )
          .orderBy('run_waits.id')
          .limit(MISSED_WAKE_BATCH)
          .execute();
        if (rows.length === 0) return;
        after = rows[rows.length - 1]!.waitId;
        for (const row of rows) {
          try {
            await executor.send(row.runId as RunId, waitTopic(row.waitId));
            writeLine(out, 'runtime', 'info', 'The sweeper woke a waiting run.', {
              runId: row.runId,
              reason: row.status === 'answered' ? 'answered' : 'timeout',
            });
          } catch (error) {
            writeLine(out, 'runtime', 'warn', 'The sweeper did not wake a waiting run. It tries again at its next pass.', {
              runId: row.runId,
              error: (error as Error).message,
            });
          }
        }
        if (rows.length < MISSED_WAKE_BATCH) return;
      }
    },
  };
}

/** Sweeper task 4 reads this number of runs in one query. */
export const OLD_VERSION_BATCH = 100;

/**
 * Sweeper task 4: cancels, with the reason `upgrade`, each unfinished run of a workflow
 * version older than the version of this instance. During a rolling restart, an old
 * instance can still admit a run at the old version. The first new instance cancels it.
 * The task leaves a run of the same or a newer version.
 *
 * The task also cancels a run of a workflow that this instance does not have, but only if
 * the run is older than the start of each live instance. An old instance does not have a
 * workflow that the new code adds. A run of that workflow is newer than the start of a
 * new instance, so the old instance leaves it. A live instance has no `stopped_at`, and
 * its last heartbeat is newer than `runtime.instanceTimeout`.
 *
 * Each cancel is the guarded change of `runs.cancel`. So it closes the open wait, and
 * then the engine cancels the workflow. A run that finished since the read stays as it is.
 */
export function cancelOldVersionsTask(options: {
  store: Pick<SystemStore, 'db'>;
  workflows: Pick<WorkflowRegistry, 'all'>;
  runs: Pick<RunService, 'cancelRun'>;
  instanceTimeoutMs: number;
  out: OutputLine;
}): SweeperTask {
  const { store, workflows, runs, out } = options;
  const registered = workflows.all();
  const names = registered.map((workflow) => workflow.name);
  // The condition uses the time of the database, as the heartbeat does.
  const oldestLiveStart = sql<Date>`(select min(started_at) from instances where stopped_at is null
    and last_seen_at >= now() - ${options.instanceTimeoutMs} * interval '1 millisecond')`;
  return {
    name: '4 cancel-old-versions',
    async run() {
      const cancelled: string[] = [];
      let after = '';
      for (;;) {
        const rows = await store.db
          .selectFrom('runs')
          .selectAll()
          .where('status', 'in', ['queued', 'running', 'waiting'])
          .where('id', '>', after)
          .where((eb) =>
            eb.or([
              ...registered.map((workflow) => eb.and([eb('workflow', '=', workflow.name), eb('workflow_version', '<', workflow.version)])),
              eb.and([
                names.length === 0 ? sql<boolean>`true` : eb('workflow', 'not in', names),
                eb('created_at', '<', oldestLiveStart),
              ]),
            ]),
          )
          .orderBy('id')
          .limit(OLD_VERSION_BATCH)
          .execute();
        if (rows.length === 0) break;
        after = rows[rows.length - 1]!.id;
        for (const row of rows) {
          if (await runs.cancelRun(row, UPGRADE_REASON)) cancelled.push(row.id);
        }
        if (rows.length < OLD_VERSION_BATCH) break;
      }
      if (cancelled.length === 0) return;
      writeLine(out, 'runtime', 'info', 'The sweeper cancelled the unfinished runs of old workflow versions.', { runIds: cancelled });
    },
  };
}

/** Sweeper task 5 checks only the runs that are older than this time. */
export const ENDED_RUN_AGE_MS = 30_000;
/** Sweeper task 5 asks the engine about this number of runs in one call. */
export const ENDED_RUN_BATCH = 100;
/** The message of a run that sweeper task 5 failed. */
export const ENDED_RUN_MESSAGE = 'The workflow engine ended the run, but the run did not finish.';

/**
 * Sweeper task 5: fails, with `internal`, each run that is `queued` or `running` for
 * more than 30 seconds while its engine workflow ended. This catches a defect of the
 * wrapper, and a workflow that DBOS stopped recovering after 100 attempts.
 *
 * The age is from `started_at`, else `created_at`. Each change is a guarded transition,
 * so a run that changed status since the read stays as it is.
 */
export function failEndedRunsTask(options: {
  store: Pick<SystemStore, 'db'>;
  records: Pick<RunRecords, 'transition'>;
  workflows: Pick<WorkflowRegistry, 'get'>;
  executor: () => Pick<Executor, 'ended'>;
  settings: Pick<RuntimeSettings, 'defaultRetentionMs'>;
  clock: Clock;
  out: OutputLine;
}): SweeperTask {
  const { store, records, workflows, settings, clock, out } = options;
  return {
    name: '5 fail-ended-runs',
    async run() {
      const executor = options.executor();
      if (executor.ended === undefined) return;
      const cutoff = new Date(clock.now().getTime() - ENDED_RUN_AGE_MS);
      let after = '';
      for (;;) {
        const rows = await store.db
          .selectFrom('runs')
          .select(['id', 'status', 'workflow'])
          .where('status', 'in', ['queued', 'running'])
          .where('id', '>', after)
          .where(sql<boolean>`coalesce(started_at, created_at) < ${cutoff}`)
          .orderBy('id')
          .limit(ENDED_RUN_BATCH)
          .execute();
        if (rows.length === 0) return;
        after = rows[rows.length - 1]!.id;
        const endedIds = new Set<string>(await executor.ended(rows.map((row) => row.id as RunId)));
        for (const row of rows) {
          if (!endedIds.has(row.id)) continue;
          const failed = await records.transition({
            id: row.id as RunId,
            workflow: row.workflow,
            from: row.status,
            to: 'failed',
            error: { code: 'internal', step: null, message: ENDED_RUN_MESSAGE },
            retentionMs: workflows.get(row.workflow)?.retentionMs ?? settings.defaultRetentionMs,
          });
          if (failed) {
            writeLine(out, 'runtime', 'warn', 'The sweeper failed a run whose workflow engine ended it.', { runId: row.id, from: row.status });
          }
        }
        if (rows.length < ENDED_RUN_BATCH) return;
      }
    },
  };
}

/** Sweeper task 6 deletes the row of an instance this time after the instance stopped or another instance recovered it. */
export const OLD_INSTANCE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Sweeper task 6: deletes the rows of old instances. SPECS.md, section "Router and runs",
 * part "3. Data", states that a row goes a day after its instance stops or another
 * instance recovers it. A platform that gives each deploy a new instance ID adds one
 * row at each deploy, so without this task the table grows without a limit.
 *
 * If the engine can recover runs, a stopped row stays until task 1 sets `recovered_at`.
 * Without its row, task 1 cannot find the instance, and its runs never resume. If the
 * engine cannot recover runs, `stopped_at` alone is enough.
 *
 * The task never deletes its own row. The heartbeat writes a deleted row again in any case.
 */
export function deleteOldInstancesTask(options: {
  store: Pick<SystemStore, 'db'>;
  /** The ID of this instance. */
  self: string;
  /** True if the engine can recover runs, so that task 1 sets `recovered_at`. */
  recovers: boolean;
  out: OutputLine;
}): SweeperTask {
  const { store, self, recovers, out } = options;
  // The condition uses the time of the database, as the heartbeat does.
  const old = (column: 'stopped_at' | 'recovered_at') =>
    sql<boolean>`${sql.ref(column)} < now() - ${OLD_INSTANCE_AGE_MS} * interval '1 millisecond'`;
  return {
    name: '6 delete-old-instances',
    async run() {
      const deleted = await store.db
        .deleteFrom('instances')
        .where('id', '<>', self)
        .where((eb) => (recovers ? old('recovered_at') : eb.or([old('stopped_at'), old('recovered_at')])))
        .returning('id')
        .execute();
      if (deleted.length === 0) return;
      writeLine(out, 'runtime', 'info', 'The sweeper deleted the rows of old instances.', {
        instances: deleted.map((row) => row.id).sort(),
      });
    },
  };
}
