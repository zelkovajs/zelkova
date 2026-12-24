import type { z } from 'zod';

import type { AnswerRule } from '../access/index.js';
import { ZelkovaError } from '../contracts/index.js';
import type { Duration, Permission, RunId } from '../contracts/index.js';

import type { ToolCaller } from './hooks.js';

// The types in this file are the public interface of a workflow. `WorkflowInstance`,
// `WorkflowClass`, `workflowOptionsOf` and `fromNonRetryable` are additions.

export interface WorkflowOptions<I extends z.ZodTypeAny, O extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  input: I;
  output?: O;
  version: number;                    // a positive integer; bump it whenever steps or waits change
  permissions: readonly Permission[]; // needed to start the workflow
  answerPermissions?: readonly Permission[]; // each permission that a wait names in from: { permission }
  timeout?: Duration;                 // active time for the whole run; default runtime.defaultRunTimeout
  retention?: Duration;               // how long results are kept after the run ends; default 30d
  concurrency?: number;               // most runs of this workflow running at once, across all instances
  autoApprove?: readonly string[];    // tools exempt from approval when offered to a model
}

export interface StepOptions {
  retry?: { attempts?: number; backoff?: 'exponential' | 'fixed'; initial?: Duration; max?: Duration };
  timeout?: Duration;
}

export interface WaitOptions<S extends z.ZodTypeAny> {
  name?: string;                      // replay key; default wait-1, wait-2, ... in call order
  question: string;
  schema: S;
  from?: Exclude<AnswerRule, { starter: true }>; // default: only the starter may answer
  humanOnly?: boolean;                // always true for approval waits the runtime opens itself
  timeout?: Duration;                 // default runtime.defaultWaitTimeout
  default?: z.infer<S>;               // used when the wait times out; without it the run fails
}

/**
 * What workflow code sees. The executor (issue #15) implements it. Waits arrive in
 * milestone 2, and `tools` comes from the tools module (issue #16).
 */
export interface WorkflowContext {
  readonly runId: RunId;
  /** Aborts when the run is cancelled or times out; inside a step, also when the step times out. */
  readonly signal: AbortSignal;
  /** `${runId}:${stepName}`. Readable only inside a step; elsewhere it throws. */
  readonly idempotencyKey: string;
  step<T>(name: string, fn: () => Promise<T>, options?: StepOptions): Promise<T>;
  /**
   * Runs `fn` as a named part of the workflow, and returns its value. The sections in
   * `run()` define the diagram of the workflow, so call this function directly in `run()`
   * with a fixed name. The startup refuses each other section. A section holds steps,
   * waits and model calls. It saves no value of its own, so a replay runs `fn` again. A
   * name can come again, for example in a loop. Two sections cannot be open at the same time.
   */
  section<T>(name: string, fn: () => Promise<T>): Promise<T>;
  waitForInput<S extends z.ZodTypeAny>(options: WaitOptions<S>): Promise<z.infer<S>>;
  readonly tools: ToolCaller;
}

/** Workflow code throws this error to stop the retries of a step. It becomes `ZelkovaError('non_retryable')`. */
export class NonRetryableError extends Error {}

NonRetryableError.prototype.name = 'NonRetryableError';

/** The instance side of a workflow class. The executor creates the instance and calls `run`. */
export interface WorkflowInstance {
  run(input: unknown, ctx: WorkflowContext): Promise<unknown>;
}

/** A class that `@Workflow` decorated. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a workflow class can take any constructor parameters, for injection.
export type WorkflowClass = abstract new (...args: any[]) => WorkflowInstance;

const OPTIONS = new WeakMap<object, WorkflowOptions<z.ZodTypeAny, z.ZodTypeAny>>();

/**
 * Marks a class as a workflow. The decorator only records the options. The startup
 * checks in `defineWorkflows` read them.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the options have loose types, so each workflow keeps its own schemas.
export function Workflow(options: WorkflowOptions<any, any>): ClassDecorator {
  return (target) => {
    OPTIONS.set(target, options);
  };
}

/** The options of a class that `@Workflow` decorated, or `undefined` for each other class. */
export function workflowOptionsOf(target: object): WorkflowOptions<z.ZodTypeAny, z.ZodTypeAny> | undefined {
  return OPTIONS.get(target);
}

/** Turns a `NonRetryableError` into `ZelkovaError('non_retryable')`. Returns each other value as it is. */
export function fromNonRetryable(error: unknown): unknown {
  if (!(error instanceof NonRetryableError)) return error;
  return new ZelkovaError('non_retryable', error.message, undefined, { cause: error });
}
