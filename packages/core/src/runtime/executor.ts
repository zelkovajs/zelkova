import type { Clock, Metrics, RunId } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import type { RunStatus } from './migrations.js';
import type { RunRecords } from './records.js';
import type { WorkflowRegistry } from './registry.js';
import type { RuntimeSettings } from './settings.js';
import type { ReloginRuleSource } from './types.js';

/** A queued run that the router gives to the executor. */
export interface QueuedRun {
  runId: RunId;
  workflow: string;
  version: number;
}

/**
 * The engine under the runtime. `dbosExecutor` implements it on DBOS Transact 5.7: one
 * DBOS workflow and one queue named `<workflow>@<version>` for each workflow. The
 * `memoryExecutor` implements it in memory for the tests, as decision 0001 states.
 */
export interface Executor {
  /**
   * Gives a queued run to the engine and returns at once, before the run executes.
   * The run ID is the engine's workflow ID, so a second call for one run has no effect.
   * The engine gets only the run ID. It reads everything else through `ExecutorHost.records`.
   */
  enqueue(run: QueuedRun): Promise<void>;
  /**
   * Stops the engine. The runtime calls it from `close`. The engine stops taking runs
   * from its queues at once. Then it waits until each run waits, sleeps or ends, for up
   * to `graceMs`. A run at a wait does not hold up the stop.
   */
  close?(options?: { graceMs: number }): Promise<void>;
  /**
   * Gives the unfinished runs of each named instance to the live instances. For DBOS,
   * the instance ID is the executor ID. Sweeper task 1 calls it. An engine without
   * this method cannot recover the runs of a different instance.
   * @returns the number of runs that the engine recovered.
   */
  recover?(instanceIds: string[]): Promise<number>;
  /**
   * Returns each run of `runIds` whose engine workflow ended: for DBOS, the status is
   * `ERROR`, `SUCCESS`, `CANCELLED` or `MAX_RECOVERY_ATTEMPTS_EXCEEDED`. A run that
   * the engine does not have did not end. Sweeper task 5 calls it.
   */
  ended?(runIds: RunId[]): Promise<RunId[]>;
  /**
   * Returns each run of `runIds` that the engine has a workflow for, in any status. For
   * DBOS, `DBOS.listWorkflows` returns the workflow. Sweeper task 2 calls it, and it
   * enqueues each queued run that the engine does not have. An engine without this
   * method gets no second enqueue from the sweeper.
   */
  known?(runIds: RunId[]): Promise<RunId[]>;
  /**
   * Returns the number of runs that this instance executes now: the places in use of the
   * instance limit. The heartbeat writes it to the column `running` of the instance row.
   * An engine without this method gives 0.
   */
  running?(): number;
  /**
   * Sends a message with no content to the run on `topic`. The run receives it in
   * `Durable.recv`. A message that arrives before the run calls `recv` is not lost. For
   * DBOS, it is `DBOS.send(runId, null, topic)`. `runs.answer` calls it to wake a run at
   * a wait. An engine without this method cannot wake a run, and the run reads its wait
   * again only after `recv` returns by itself.
   */
  send?(runId: RunId, topic: string): Promise<void>;
  /**
   * Returns each step that the engine saved for the run, in the order of the engine. A
   * run that the engine does not have gives an empty list. For DBOS, it is
   * `DBOS.listWorkflowSteps(runId)`. `runs.steps` calls it. An engine without this
   * method gives no steps.
   */
  steps?(runId: RunId): Promise<EngineStep[]>;
  /**
   * Cancels the engine workflow of the run. The workflow stops at its next engine call,
   * and a later message does not start it again. A queued workflow leaves its queue. A
   * run that the engine does not have, or that ended, does not change. For DBOS, it is
   * `DBOS.cancelWorkflow(runId)`. `runs.cancel` calls it after the run record is
   * `cancelled`.
   */
  cancel?(runId: RunId): Promise<void>;
}

/** One step that the engine saved for a run, in the order of the engine. */
export interface EngineStep {
  /** The engine name of the step, for example `draft#2` or `$start`. */
  name: string;
  /** The saved value of the step. For an attempt of a user step, it is an `AttemptOutcome`. */
  output: unknown;
  /** The start of the step in epoch milliseconds, if the engine saved it. */
  startedAtMs?: number;
  /** The end of the step in epoch milliseconds, if the engine saved it. */
  completedAtMs?: number;
}

/** What the runtime gives to the factory of the executor. */
export interface ExecutorHost {
  workflows: WorkflowRegistry;
  /** The run record. The executor changes the status only through `records.transition`. */
  records: RunRecords;
  /** The executor opens `access.scope()` around each run, and checks permissions through it. */
  access: AccessManagement;
  logger: Logger;
  store: SystemStore;
  clock: Clock;
  settings: RuntimeSettings;
  /** Receives each step retry. The default records nothing. */
  metrics?: Pick<Metrics, 'stepRetried'>;
  /**
   * Registers a listener for each committed status change of a run, on every instance.
   * The wrapper uses it to abort `ctx.signal` after a cancel of the run. Returns the
   * function that removes the listener. Without it, a step in progress does not stop early.
   */
  subscribe?(listener: (id: RunId, status: RunStatus) => void): () => void;
  /**
   * Milestone 7: the re-login waits. `rule` gives the rule source that the browser module
   * set, or null. `publicUrl` is `server.publicUrl` with no trailing slash, for the link to
   * the login view. Without it, no re-login wait opens.
   */
  relogins?: { rule(): ReloginRuleSource | null; publicUrl: string };
}

/** Makes the executor. `createRuntime` calls it once, after the run record exists. */
export type ExecutorFactory = (host: ExecutorHost) => Executor | Promise<Executor>;
