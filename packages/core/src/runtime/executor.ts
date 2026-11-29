import type { Clock, Metrics, RunId } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import type { RunRecords } from './records.js';
import type { WorkflowRegistry } from './registry.js';
import type { RuntimeSettings } from './settings.js';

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
  /** Stops the engine. The runtime calls it from `close`. */
  close?(): Promise<void>;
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
}

/** Makes the executor. `createRuntime` calls it once, after the run record exists. */
export type ExecutorFactory = (host: ExecutorHost) => Executor | Promise<Executor>;
