import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

import { sql } from 'kysely';
import { z } from 'zod';

import {
  ERROR_RULES,
  RELOGIN_PREFIX,
  ZelkovaError,
  createIdGenerator,
  isErrorCode,
  isReloginFailure,
  noMetrics,
  parseDuration,
  toZelkovaError,
  writeLine,
} from '../contracts/index.js';
import type { AccountId, Caller, ErrorCode, OutputLine, RunId, WaitId } from '../contracts/index.js';
import type { AnswerRule } from '../access/index.js';
import { withLogScope } from '../logger/index.js';
import type { EncContext } from '../store/index.js';

import type { ExecutorHost } from './executor.js';
import type { Restriction, RunHooks, ToolCaller } from './hooks.js';
import type { InstanceLimiter } from './limiter.js';
import { FINISHED_STATUSES } from './records.js';
import { loginViewUrl, reloginQuestion } from './relogins.js';
import type { WorkflowDefinition } from './registry.js';
import { fromNonRetryable } from './workflow.js';
import type { StepOptions, WaitOptions, WorkflowContext, WorkflowInstance } from './workflow.js';
import { createWaitStore, waitTopic } from './waits.js';
import type { WaitState } from './waits.js';

/**
 * The durable calls that an engine gives to one execution of the wrapper. DBOS
 * supplies them with `DBOS.runStep` and `DBOS.sleep`. The in-memory engine supplies
 * them from its own memory. The shared wrapper below holds all of Zelkova's rules.
 */
export interface Durable {
  /**
   * Runs `fn` once and saves its value. On a replay, returns the saved value and does
   * not run `fn`. The engine does no retries: the wrapper does its own retries.
   */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** A sleep that keeps its end time across a restart. */
  sleep(ms: number): Promise<void>;
  /**
   * Waits for a message on the topic, from `Executor.send`, and saves that it received
   * it. On a replay, returns at once. A message that arrived before the call is not
   * lost. The engine returns without a message after `timeoutMs`, if given. The engine
   * can also return earlier without a message, for example after a time that it
   * chooses. So the caller reads its state again after each return.
   */
  recv(topic: string, timeoutMs?: number): Promise<void>;
  /**
   * Aborts when the engine abandons this execution, as at a crash, or when a different
   * execution takes the run, as when DBOS fences this execution out. The execution then
   * stops at once and saves nothing more. The engine runs the wrapper again later, or the
   * other execution ends the run.
   */
  abandoned?: AbortSignal;
}

/** The value that DBOS saves for one attempt of a step. It holds only ciphertext and safe metadata. */
export type AttemptOutcome =
  | { ok: string }
  | {
      error: {
        code: ErrorCode;
        message: string;
        details?: Record<string, unknown>;
        scope?: 'step' | 'run';
        /** True if the attempt started a `repeatSafe: false` tool. The step then does not retry. */
        unsafe?: true;
      };
    };

/** The bookkeeping steps of the wrapper. A user step always has `#<attempt>` in its engine name, so the names never collide. */
export const START_STEP = '$start';
export const FINISH_STEP = '$finish';

/** The engine name of a mark of a section: `$section:<n>:start` or `$section:<n>:end`. */
export const SECTION_PREFIX = '$section:';

/** The name of a section: one line of 1 to 100 characters, with no space at its ends. The API shows it as plain text. */
const SECTION_NAME = /^\S(?:.{0,98}\S)?$/u;

/** The jitter of a retry backoff: ±20%. */
export const BACKOFF_JITTER = 0.2;

/** The most re-login waits of one step. After them, a failed session check is an ordinary retryable error. */
export const MAX_RELOGINS = 3;

/** The answer schema of a re-login wait: an empty object. A saved session answers the wait, not a form. */
const RELOGIN_SCHEMA = z.object({});

/** The queue and the engine workflow of a workflow: `<workflow>@<version>`. */
export function queueName(workflow: Pick<WorkflowDefinition, 'name' | 'version'>): string {
  return `${workflow.name}@${workflow.version}`;
}

/** The encryption context of a step result that DBOS saves: `dbos|step|<run id>/<step name>`. */
export function stepEncContext(runId: string, stepName: string, column: 'step' | 'step-error' = 'step'): EncContext {
  return { table: 'dbos', column, rowId: `${runId}/${stepName}` };
}

export interface RunExecutionOptions {
  host: ExecutorHost;
  /** The instance limit, shared by all queues of the instance. */
  limiter: InstanceLimiter;
  /** Makes the instance of a workflow class. The default calls the constructor with no arguments. */
  instantiate?: (workflow: WorkflowDefinition) => WorkflowInstance;
  /** Makes `ctx.tools` for a run. The tools module (issue #16) supplies it. */
  tools?: (runId: RunId) => ToolCaller;
  /** A number in [0, 1) for the jitter. The default is `Math.random`. */
  random?: () => number;
  out: OutputLine;
}

export interface RunExecution {
  /** The wrapper: executes the run from its first unfinished step to its end. */
  execute(runId: RunId, durable: Durable): Promise<void>;
}

/** What the hooks read about the run that the current code belongs to. */
interface RunFrame {
  runId: RunId;
  accountId: AccountId;
  caller: Caller;
  workflow: WorkflowDefinition;
  signal: AbortSignal;
  step(name: string, fn: () => Promise<unknown>, options?: StepOptions): Promise<unknown>;
  /** Reserves a name in this execution of the run. A step and a model call share these names. */
  reserve(name: string): void;
  /** Opens a wait with this answer rule, and returns the answer and its account. `ctx.waitForInput` and `RunHooks.approval` use it. */
  wait(options: WaitOptions<z.ZodTypeAny>, rule: AnswerRule, tool?: string): Promise<WaitAnswer>;
  /** Records a `repeatSafe: false` tool of the current step in `run_unsafe_calls`. */
  markUnsafe(tool: string): Promise<void>;
  /** Narrows `runs.restricted_models` of this run, adds the context to `runs.restricted_contexts`, and commits at once. */
  restrictModels(context: string, models: readonly string[]): Promise<void>;
  /** Reads `runs.restricted_models` and `runs.restricted_contexts` of this run from the database. */
  restriction(): Promise<Restriction | null>;
  /** Set inside a step. `unsafe` becomes true when the attempt starts a `repeatSafe: false` tool. */
  current?: { name: string; signal: AbortSignal; unsafe: boolean };
}

const frames = new AsyncLocalStorage<RunFrame>();

/** The error of an abandoned execution. It never reaches the run record. */
class Abandoned extends Error {}

/**
 * The error of a run that something else ended, for example a cancel during a wait or
 * a step. The wrapper then ends and changes nothing more.
 */
class Ended extends Error {}

/** The answer schema of an approval. `RunHooks.approval` returns this value and the account that answered. */
export const APPROVAL_SCHEMA = z.object({ approve: z.boolean(), note: z.string().max(500).optional() });

/** The parsed answer of a wait, and the account that answered it. A default answer has no account. */
interface WaitAnswer {
  value: unknown;
  answeredBy: AccountId | null;
}

function currentFrame(what: string): RunFrame {
  const frame = frames.getStore();
  if (frame === undefined) throw new ZelkovaError('internal', `${what} works only inside a run.`);
  return frame;
}

/**
 * Refuses a step name or a wait name that starts with `$`. The engine names of its own
 * steps start with `$`, and `runs.steps` hides them. A user name with `$` can then
 * collide with an engine name, or disappear from the list.
 */
function refuseEngineName(kind: 'step' | 'wait', name: string): void {
  if (name.startsWith('$')) {
    throw new ZelkovaError('invalid_input', `The ${kind} name "${name}" starts with "$". Zelkova keeps names that start with "$" for its own steps.`, {
      [kind]: name,
    });
  }
}

/** The `RunHooks` of the runtime, for the tools module, the data module and the tool loop of a model. */
export const runHooks: RunHooks = {
  current() {
    const frame = currentFrame('RunHooks.current');
    return {
      runId: frame.runId,
      accountId: frame.accountId,
      caller: frame.caller,
      workflow: frame.workflow.name,
      step: frame.current?.name ?? null,
      signal: frame.current?.signal ?? frame.signal,
    };
  },
  subStep<T>(name: string, fn: () => Promise<T>) {
    return currentFrame('RunHooks.subStep').step(name, fn) as Promise<T>;
  },
  reserveStep: (name) => currentFrame('RunHooks.reserveStep').reserve(name),
  autoApproved(tool) {
    return currentFrame('RunHooks.autoApproved').workflow.autoApprove.includes(tool);
  },
  markUnsafe: (tool) => currentFrame('RunHooks.markUnsafe').markUnsafe(tool),
  async approval(name, question, answerable, tool) {
    const frame = currentFrame('RunHooks.approval');
    // An approval of an action tool always comes from a person. It has no default answer, so a person answered it.
    const { value, answeredBy } = await frame.wait({ name, question, schema: APPROVAL_SCHEMA }, { ...answerable, humanOnly: true }, tool);
    if (answeredBy === null) throw new ZelkovaError('internal', `The approval "${name}" has no account that answered it.`, { wait: name });
    return { ...(value as z.infer<typeof APPROVAL_SCHEMA>), approver: answeredBy };
  },
  restrictModels: (context, models) => currentFrame('RunHooks.restrictModels').restrictModels(context, models),
  restriction: () => currentFrame('RunHooks.restriction').restriction(),
};

const noTools: ToolCaller = {
  call: () => Promise.reject(new ZelkovaError('internal', 'This runtime has no tools module.')),
};

/** Returns the JSON text of the value, or `undefined` if JSON does not keep the value unchanged. */
function jsonText(value: unknown): string | undefined {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (text === undefined) return undefined;
  return isDeepStrictEqual(JSON.parse(text), value) ? text : undefined;
}

/** Keeps the details only if they are JSON, so that DBOS can save them. */
function jsonDetails(details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (details === undefined) return undefined;
  try {
    const text = JSON.stringify(details);
    return text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

function durationMs(step: string, field: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  try {
    const ms = parseDuration(value);
    if (ms >= 1) return ms;
  } catch {
    // The error below names the field.
  }
  throw new ZelkovaError('internal', `The step "${step}" has the ${field} "${value}", which is not a duration longer than 0ms.`, {
    step,
  });
}

/** The timeout of a wait in milliseconds, from its `timeout` option or the default. */
function waitDurationMs(wait: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  try {
    const ms = parseDuration(value);
    if (ms >= 1) return ms;
  } catch {
    // The error below names the wait.
  }
  throw new ZelkovaError('internal', `The wait "${wait}" has the timeout "${value}", which is not a duration longer than 0ms.`, { wait });
}

/** The delay that `details.retryAfter` asks for, as a duration such as `30s` or a number of milliseconds. */
function retryAfterMs(details: Record<string, unknown> | undefined): number | undefined {
  const value = details?.retryAfter;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    try {
      return parseDuration(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Makes the wrapper that every engine workflow calls. */
export function createRunExecution(options: RunExecutionOptions): RunExecution {
  const { host, limiter, out } = options;
  const { records, workflows, access, logger, store, clock, settings } = host;
  const metrics = host.metrics ?? noMetrics;
  const random = options.random ?? Math.random;
  const instantiate =
    options.instantiate ??
    ((workflow: WorkflowDefinition) => new (workflow.target as unknown as new () => WorkflowInstance)());
  const waits = createWaitStore({ store, records, logger, clock });
  const ids = createIdGenerator(clock);

  async function execute(runId: RunId, durable: Durable): Promise<void> {
    // Each start reads the status outside any step. A finished run stays finished.
    const row = await records.read(runId);
    if (row === undefined || FINISHED_STATUSES.includes(row.status)) return;
    const workflow = workflows.get(row.workflow);
    if (workflow === undefined || workflow.version !== row.workflow_version) {
      // The queue names the version, so only a bug sends a run to the wrong code.
      writeLine(out, 'runtime', 'error', 'The executor got a run whose workflow version this instance does not have.', { runId });
      return;
    }

    // Cancellation: the notification of a cancel reaches each instance. On the
    // instance that executes the run, it aborts `ctx.signal`, so a step can stop early.
    const cancel = new AbortController();
    const unsubscribe = host.subscribe?.((id, status) => {
      if (id === runId && status === 'cancelled') cancel.abort(new ZelkovaError('cancelled', 'The runtime cancelled the run.', { runId }));
    });
    const free = await limiter.acquire();
    try {
      await withLogScope({ runId, workflow: row.workflow, accountId: row.caller_account_id as AccountId }, () =>
        access.scope(() => executeWith(runId, durable, workflow, row, cancel.signal)),
      );
    } catch (error) {
      if (error instanceof Abandoned || durable.abandoned?.aborted) return;
      throw error;
    } finally {
      unsubscribe?.();
      free();
    }
  }

  async function executeWith(
    runId: RunId,
    durable: Durable,
    workflow: WorkflowDefinition,
    row: NonNullable<Awaited<ReturnType<typeof records.read>>>,
    cancelled: AbortSignal,
  ): Promise<void> {
    const retentionMs = workflow.retentionMs ?? settings.defaultRetentionMs;
    const timeoutMs = workflow.timeoutMs ?? settings.defaultRunTimeoutMs;

    // The run moves from queued to running, in a step.
    const started = await durable.step(START_STEP, async () => {
      if (await records.transition({ id: runId, from: 'queued', to: 'running' })) return true;
      // A replay after a crash finds the run already running.
      return (await records.read(runId))?.status === 'running';
    });
    if (!started) return;

    const caller = records.callerOf(row);
    const input = await records.input(row);
    const runController = new AbortController();
    const abandoned = durable.abandoned;
    const checkAbandoned = (): void => {
      if (abandoned?.aborted) throw new Abandoned();
    };
    const onCancel = (): void => runController.abort(cancelled.reason);
    if (cancelled.aborted) onCancel();
    else cancelled.addEventListener('abort', onCancel, { once: true });
    /** True after a wait timed out and failed the run. */
    let failedAtWait = false;
    /** After a cancel or a failed wait, no later step or wait starts. The run already has its final status. */
    const checkStopped = (): void => {
      checkAbandoned();
      if (cancelled.aborted || failedAtWait) throw new Ended();
    };

    // `active_ms` counts only the time that the run executes.
    let activeMs = Number(row.active_ms);
    let mark = clock.now().getTime();
    let runTimeout: ZelkovaError | null = null;
    const timeoutError = (): ZelkovaError =>
      new ZelkovaError('timeout', `The run took longer than its timeout of ${timeoutMs} ms.`, { scope: 'run', timeoutMs });
    const timeOut = (): ZelkovaError => {
      if (runTimeout === null) {
        runTimeout = timeoutError();
        runController.abort(runTimeout);
      }
      return runTimeout;
    };
    const elapsed = (): number => activeMs + (clock.now().getTime() - mark);
    /** Adds the time since the last boundary to `active_ms`, and checks the run timeout. */
    const boundary = async (): Promise<void> => {
      const now = clock.now().getTime();
      activeMs += now - mark;
      mark = now;
      await store.db.updateTable('runs').set({ active_ms: activeMs }).where('id', '=', runId).where('status', '=', 'running').execute();
      if (activeMs >= timeoutMs) throw timeOut();
    };

    // Each execution starts with no names. A replay after a restart then reserves the same names again.
    const used = new Set<string>();
    const reserve = (name: string): void => {
      refuseEngineName('step', name);
      if (used.has(name)) throw new ZelkovaError('internal', `The run uses the step name "${name}" twice.`, { step: name });
      used.add(name);
    };
    const errorSteps = new WeakMap<object, string>();

    const step = async <T>(name: string, fn: () => Promise<T>, stepOptions: StepOptions = {}): Promise<T> => {
      checkStopped();
      if (typeof name !== 'string' || name === '') throw new ZelkovaError('internal', 'A step needs a name.');
      if (frames.getStore()?.current !== undefined) {
        throw new ZelkovaError('internal', `The step "${name}" runs inside another step.`, { step: name });
      }
      reserve(name);

      const retry = stepOptions.retry ?? {};
      const attempts = retry.attempts ?? settings.defaultRetry.attempts;
      if (!Number.isSafeInteger(attempts) || attempts < 1) {
        throw new ZelkovaError('internal', `The step "${name}" must have 1 or more attempts.`, { step: name });
      }
      const initialMs = durationMs(name, 'retry.initial', retry.initial, settings.defaultRetry.initialMs);
      const maxMs = durationMs(name, 'retry.max', retry.max, settings.defaultRetry.maxMs);
      const stepTimeoutMs = durationMs(name, 'timeout', stepOptions.timeout, settings.defaultStepTimeoutMs);

      const tagged = (error: unknown): never => {
        if (typeof error === 'object' && error !== null) errorSteps.set(error, name);
        throw error;
      };
      // The re-login waits of this step, with each 'retry' result of the rule source. They do
      // not count against the retry policy, so `n - relogins` is the attempt for that policy.
      let relogins = 0;
      for (let n = 1; ; n += 1) {
        checkStopped();
        await boundary().catch(tagged);
        const attemptName = `${name}#${n}`;
        const tries = n - relogins;
        const mayRelogin = relogins < MAX_RELOGINS;
        const outcome = await durable.step(attemptName, () => attempt(name, attemptName, n, tries, attempts, fn, stepTimeoutMs, mayRelogin));
        checkStopped();
        await boundary().catch((error: unknown) => {
          // A run timeout at this boundary overrides a step error, but not a step result.
          if ('error' in outcome) tagged(error);
        });

        if ('ok' in outcome) {
          return store.crypto.decrypt<T>(Buffer.from(outcome.ok, 'base64'), stepEncContext(runId, attemptName));
        }
        const failure = outcome.error;
        if (failure.scope === 'run') {
          const error = timeOut();
          errorSteps.set(error, name);
          throw error;
        }
        // A failed session check of a browser adapter waits for a login, and then runs the
        // step again. A step that started a `repeatSafe: false` tool fails below instead.
        if (mayRelogin && failure.unsafe !== true && isReloginFailure(failure.code, failure.details)) {
          if (await relogin(failure.details!)) {
            relogins += 1;
            continue;
          }
        }
        const message = await store.crypto.decrypt<string>(
          Buffer.from(failure.message, 'base64'),
          stepEncContext(runId, attemptName, 'step-error'),
        );
        const rule = ERROR_RULES[failure.code].retry;
        const retryable = rule === 'always' || (rule === 'step-timeout' && failure.scope === 'step');
        // A step that started a `repeatSafe: false` tool never retries, whatever its error.
        if (failure.unsafe === true && failure.code !== 'non_retryable') {
          // After an unsafe step fails, the run fails with
          // `non_retryable`. `details.cause` keeps the code of the step's own error.
          const error = new ZelkovaError('non_retryable', message, { ...failure.details, step: name, cause: failure.code });
          errorSteps.set(error, name);
          throw error;
        }
        if (!retryable || tries >= attempts || failure.unsafe === true) {
          const error = new ZelkovaError(failure.code, message, failure.details);
          errorSteps.set(error, name);
          throw error;
        }
        await durable.sleep(backoffMs(tries, retry.backoff ?? 'exponential', initialMs, maxMs, failure.details));
      }
    };

    /** One attempt: the body of one engine step. It never throws for an error of `fn`. */
    const attempt = async <T>(
      name: string,
      attemptName: string,
      n: number,
      tries: number,
      attempts: number,
      fn: () => Promise<T>,
      stepTimeoutMs: number,
      mayRelogin: boolean,
    ): Promise<AttemptOutcome> => {
      const controller = new AbortController();
      const onRunAbort = (): void => controller.abort(runController.signal.reason);
      const onAbandon = (): void => controller.abort(new Abandoned());
      if (runController.signal.aborted) onRunAbort();
      runController.signal.addEventListener('abort', onRunAbort, { once: true });
      abandoned?.addEventListener('abort', onAbandon, { once: true });
      const stepTimer = clock.setTimeout(() => {
        controller.abort(new ZelkovaError('timeout', `The step "${name}" took longer than ${stepTimeoutMs} ms.`, {
          scope: 'step',
          step: name,
          timeoutMs: stepTimeoutMs,
        }));
      }, stepTimeoutMs);
      const remaining = Math.max(0, timeoutMs - elapsed());
      const runTimer = clock.setTimeout(() => void timeOut(), remaining);
      const startedAt = clock.now().getTime();

      let outcome: AttemptOutcome;
      let stack: string | undefined;
      const current = { name, signal: controller.signal, unsafe: false };
      try {
        const frame = frames.getStore();
        const body = frames.run({ ...frame!, current }, fn);
        body.catch(() => {});
        const aborted = new Promise<never>((_, reject) => {
          if (controller.signal.aborted) reject(controller.signal.reason);
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
        });
        aborted.catch(() => {});
        const value = await Promise.race([body, aborted]);
        const text = jsonText(value);
        if (text === undefined) {
          throw new ZelkovaError('internal', `The step "${name}" returned a value that JSON does not keep unchanged.`, { step: name });
        }
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes > settings.maxStepResultBytes) {
          throw new ZelkovaError('internal', `The step "${name}" returned ${bytes} bytes. The limit is ${settings.maxStepResultBytes} bytes.`, {
            step: name,
          });
        }
        const blob = await store.crypto.encrypt(value, stepEncContext(runId, attemptName));
        outcome = { ok: blob.toString('base64') };
      } catch (raw) {
        if (raw instanceof Abandoned) throw raw;
        const reason = fromNonRetryable(raw);
        const error = toZelkovaError(reason);
        if (!(reason instanceof ZelkovaError)) stack = reason instanceof Error ? reason.stack : undefined;
        const isRunTimeout = runTimeout !== null && error === runTimeout;
        const isStepTimeout = !isRunTimeout && error.code === 'timeout' && error.details?.scope === 'step';
        const code = isErrorCode(error.code) ? error.code : 'internal';
        const message = await store.crypto.encrypt(error.message, stepEncContext(runId, attemptName, 'step-error'));
        const details = jsonDetails(error.details);
        outcome = {
          error: {
            code,
            message: message.toString('base64'),
            ...(details !== undefined ? { details } : {}),
            ...(isRunTimeout ? { scope: 'run' as const } : isStepTimeout ? { scope: 'step' as const } : {}),
            ...(current.unsafe ? { unsafe: true as const } : {}),
          },
        };
      } finally {
        stepTimer.cancel();
        runTimer.cancel();
        runController.signal.removeEventListener('abort', onRunAbort);
        abandoned?.removeEventListener('abort', onAbandon);
      }

      const failure = 'error' in outcome ? outcome.error : undefined;
      const rule = failure === undefined ? undefined : ERROR_RULES[failure.code].retry;
      // A failed session check that can open a re-login wait is not a retry. If the rule
      // source then gives null, the step retries after all. Only a browser adapter gives a
      // connection in the error, so the source gives null only for an undeclared name.
      const willRetry =
        failure !== undefined &&
        failure.scope !== 'run' &&
        tries < attempts &&
        failure.unsafe !== true &&
        !(mayRelogin && isReloginFailure(failure.code, failure.details)) &&
        (rule === 'always' || (rule === 'step-timeout' && failure.scope === 'step'));
      // The attempt runs inside the engine step, so a replay does not count the retry again.
      if (willRetry) metrics.stepRetried(workflow.name);
      logger.write({
        kind: 'step',
        name,
        outcome: failure === undefined ? 'ok' : 'error',
        ...(failure !== undefined ? { errorCode: failure.code } : {}),
        durationMs: clock.now().getTime() - startedAt,
        meta: { attempt: n, ...(failure !== undefined ? { retry: willRetry } : {}) },
        // The stack can hold organization data, so it goes in `data`, which the logger encrypts.
        ...(stack !== undefined ? { data: { stack } } : {}),
      });
      return outcome;
    };

    const backoffMs = (
      n: number,
      backoff: 'exponential' | 'fixed',
      initialMs: number,
      maxMs: number,
      details: Record<string, unknown> | undefined,
    ): number => {
      const asked = retryAfterMs(details);
      if (asked !== undefined) return asked;
      const base = backoff === 'fixed' ? initialMs : Math.min(maxMs, initialMs * 2 ** (n - 1));
      const jitter = 1 + BACKOFF_JITTER * (2 * random() - 1);
      return Math.max(0, Math.round(base * jitter));
    };

    // Each execution starts with no wait names, as with the step names. So a replay gives
    // each unnamed wait the same name again.
    const waitNames = new Set<string>();
    let unnamedWaits = 0;

    /**
     * A wait. The run
     * waits in `Durable.recv`, and it keeps its place in its queue and in the instance
     * limit (decision 0002). The engine names of its steps start with `$wait:`. A user
     * step always has `#<attempt>` after its name, so the names never collide.
     */
    const wait = async (waitOptions: WaitOptions<z.ZodTypeAny>, rule: AnswerRule, tool?: string): Promise<WaitAnswer> => {
      checkStopped();
      if (frames.getStore()?.current !== undefined) {
        throw new ZelkovaError('internal', 'A wait cannot open inside a step.', { step: frames.getStore()!.current!.name });
      }
      if (typeof waitOptions?.question !== 'string' || waitOptions.question === '') {
        throw new ZelkovaError('internal', 'A wait needs a question.');
      }
      const schema = waitOptions.schema;
      if (schema === undefined || typeof (schema as { safeParse?: unknown }).safeParse !== 'function') {
        throw new ZelkovaError('internal', 'A wait needs a zod schema for its answer.');
      }
      const name = waitOptions.name ?? `wait-${++unnamedWaits}`;
      if (typeof name !== 'string' || name === '') throw new ZelkovaError('internal', 'A wait name must be a text that is not empty.');
      refuseEngineName('wait', name);
      if (name.startsWith(RELOGIN_PREFIX)) {
        throw new ZelkovaError('invalid_input', `The wait name "${name}" starts with "${RELOGIN_PREFIX}". Zelkova keeps that prefix for its re-login waits.`, {
          wait: name,
        });
      }
      if (waitNames.has(name)) throw new ZelkovaError('internal', `The run uses the wait name "${name}" twice.`, { wait: name });
      waitNames.add(name);
      let answerSchema: object;
      try {
        answerSchema = z.toJSONSchema(schema, { io: 'input' }) as object;
      } catch {
        throw new ZelkovaError('internal', `The answer schema of the wait "${name}" cannot become a JSON Schema.`, { wait: name });
      }
      if (waitOptions.default !== undefined && jsonText(waitOptions.default) === undefined) {
        throw new ZelkovaError('internal', `The default answer of the wait "${name}" is not JSON.`, { wait: name });
      }
      const waitTimeoutMs = waitDurationMs(name, waitOptions.timeout, settings.defaultWaitTimeoutMs);

      // The time until the wait counts toward the run timeout. The time of the wait does not.
      await boundary();
      const prefix = `$wait:${name}`;
      // Open the wait, and move the run to `waiting`.
      const waitId = await durable.step(`${prefix}#open`, () =>
        waits.open({
          id: ids('wait'),
          runId,
          name,
          question: waitOptions.question,
          answerSchema,
          answerableBy: rule,
          ...(tool !== undefined ? { tool } : {}),
          ...(waitOptions.default !== undefined ? { defaultAnswer: waitOptions.default } : {}),
          timeoutAtMs: clock.now().getTime() + waitTimeoutMs,
        }),
      );
      checkStopped();
      return follow(name, waitId, schema);
    };

    /** Waits for the answer or the timeout of the open wait, closes the wait, and returns the answer. */
    const follow = async (name: string, waitId: WaitId, schema: z.ZodTypeAny): Promise<WaitAnswer> => {
      const prefix = `$wait:${name}`;
      // Read the wait in a step. While it is open, wait for a message or
      // for its timeout. The step decides both, so a replay makes the same calls.
      let read: WaitState;
      for (let n = 1; ; n += 1) {
        read = await durable.step(`${prefix}#read-${n}`, () => waits.read(waitId));
        checkAbandoned();
        if (read.state !== 'open') break;
        await durable.recv(waitTopic(waitId), read.leftMs);
        checkStopped();
      }
      // A cancel ended the wait. The cancel gave the run its status.
      if (read.state === 'cancelled' || read.state === 'missing') throw new Ended();

      // Close the wait. An answered wait moves the run back to `running`. A wait
      // that timed out without a default fails the run.
      const end = await durable.step(`${prefix}#close`, () => waits.close({ runId, waitId, name, retentionMs }));
      if (end !== 'answered') {
        checkAbandoned();
        if (end === 'timed_out') failedAtWait = true;
        throw new Ended();
      }
      checkAbandoned();
      mark = clock.now().getTime();

      // Parse the saved answer again with the zod schema of the code.
      const answer = await waits.answer(waitId);
      const parsed = schema.safeParse(answer.value);
      if (!parsed.success) {
        const error = new ZelkovaError('invalid_input', `The answer of the wait "${name}" does not match its schema.`, {
          wait: name,
          issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path.map(String), message: issue.message })),
        });
        errorSteps.set(error, name);
        throw error;
      }
      return { value: parsed.data, answeredBy: answer.answeredBy };
    };

    // The re-login waits of the run, in the order of the code. A replay gives each one the same name.
    let reloginWaits = 0;

    /**
     * A re-login wait. The step `#open` asks the rule source of the browser module in the
     * transaction of the insert. The wait then ends when a person saves a session.
     * @returns true after the login, or at once if the source gives 'retry'; false if no
     *   source or no rule exists, so the error stays an ordinary error.
     */
    const relogin = async (details: Record<string, unknown>): Promise<boolean> => {
      const host = options.host.relogins;
      if (host === undefined) return false;
      const connection = details['connection'] as string;
      const version = typeof details['sessionVersion'] === 'number' ? details['sessionVersion'] : null;
      const name = `${RELOGIN_PREFIX}${connection}:${++reloginWaits}`;
      waitNames.add(name);
      const url = loginViewUrl(host.publicUrl, connection);
      const opened = await durable.step(`$wait:${name}#open`, async () => {
        const result = await waits.openRelogin(
          {
            id: ids('wait'),
            runId,
            name,
            question: reloginQuestion(connection, url),
            answerSchema: z.toJSONSchema(RELOGIN_SCHEMA, { io: 'input' }) as object,
            timeoutAtMs: clock.now().getTime() + settings.defaultWaitTimeoutMs,
          },
          async (tx) => (await host.rule()?.(connection, version, tx)) ?? null,
        );
        // An object, because the engine saves the value of the step as JSON.
        return { result };
      });
      checkStopped();
      if (opened.result === null) return false;
      if (opened.result !== 'retry') await follow(name, opened.result, RELOGIN_SCHEMA);
      return true;
    };

    let sections = 0;
    let openSection: string | undefined;

    /**
     * A section. It saves one engine step at its start and one at its end. Each step and
     * wait between the two marks belongs to it, so the marks need no other record.
     */
    const section = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      checkStopped();
      if (typeof name !== 'string' || !SECTION_NAME.test(name)) {
        throw new ZelkovaError('internal', 'A section needs a name of one line with 1 to 100 characters, and no space at its start or end.');
      }
      const current = frames.getStore()?.current;
      if (current !== undefined) {
        throw new ZelkovaError('internal', `The section "${name}" runs inside the step "${current.name}".`, { section: name, step: current.name });
      }
      if (openSection !== undefined) {
        throw new ZelkovaError('internal', `The section "${name}" starts before the section "${openSection}" ends.`, { section: name, open: openSection });
      }
      openSection = name;
      const prefix = `${SECTION_PREFIX}${++sections}`;
      const end = (ok: boolean) => durable.step(`${prefix}:end`, async () => ({ ok }));
      try {
        await durable.step(`${prefix}:start`, async () => ({ name }));
        checkStopped();
        let value: T;
        try {
          value = await fn();
        } catch (error) {
          // A run that stopped saves no more steps. The status of the run then gives the status of the section.
          checkStopped();
          await end(false);
          throw error;
        }
        checkStopped();
        await end(true);
        checkStopped();
        return value;
      } finally {
        openSection = undefined;
      }
    };

    const ctx: WorkflowContext = {
      runId,
      get signal() {
        return frames.getStore()?.current?.signal ?? runController.signal;
      },
      get idempotencyKey() {
        const current = frames.getStore()?.current;
        if (current === undefined) throw new ZelkovaError('internal', 'ctx.idempotencyKey works only inside a step.');
        return `${runId}:${current.name}`;
      },
      step,
      section,
      waitForInput<S extends z.ZodTypeAny>(waitOptions: WaitOptions<S>): Promise<z.infer<S>> {
        const { from, humanOnly } = waitOptions ?? {};
        // A role can grant only a declared permission. So an undeclared answer permission
        // gives a wait that no person can answer, and the wait does not open.
        const permission = from !== undefined && 'permission' in from ? from.permission : undefined;
        if (permission !== undefined && !workflow.permissions.includes(permission) && !workflow.answerPermissions.includes(permission)) {
          return Promise.reject(
            new ZelkovaError(
              'internal',
              `A wait names the answer permission "${permission}", but the workflow "${workflow.name}" does not declare it. ` +
                'Add it to answerPermissions in the @Workflow options.',
              { permission, workflow: workflow.name },
            ),
          );
        }
        const rule: AnswerRule = { ...(from ?? { starter: true as const }), ...(humanOnly === true ? { humanOnly: true } : {}) };
        return wait(waitOptions, rule).then((answer) => answer.value as z.infer<S>);
      },
      tools: options.tools?.(runId) ?? noTools,
    };

    /**
     * A tool that must never repeat. The insert commits before the tool runs. If the row
     * exists already, an earlier attempt started the tool, so the tool does not run
     * again.
     */
    const markUnsafe = async (tool: string): Promise<void> => {
      const current = frames.getStore()?.current;
      if (current === undefined) {
        throw new ZelkovaError('internal', `The tool "${tool}" must never run twice, so it runs only inside a step.`, { tool });
      }
      // The attempt holds the row already. A second such call in the same attempt needs no new row.
      if (current.unsafe) return;
      const inserted = await store.db
        .insertInto('run_unsafe_calls')
        .values({ run_id: runId, step: current.name, tool, started_at: clock.now() })
        .onConflict((oc) => oc.columns(['run_id', 'step']).doNothing())
        .executeTakeFirst();
      if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 0) {
        throw new ZelkovaError(
          'non_retryable',
          `An earlier attempt of the step "${current.name}" started a tool that must never run twice, and did not finish. ` +
            'Check whether its action happened.',
          { step: current.name, tool },
        );
      }
      current.unsafe = true;
    };

    /**
     * The commit of a restriction. The update commits at once, outside each step, so the
     * restriction stays when the step fails later. The first restriction sets the models.
     * Each later one keeps only the models in both lists, in their order. One `UPDATE`
     * also adds the context, with the models after the read, at its first read. So the
     * two columns always agree. A second call with the same context changes nothing.
     */
    const restrictModels = async (context: string, models: readonly string[]): Promise<void> => {
      const list = sql`${[...models]}::text[]`;
      // Each SET expression reads the old row, so both columns use this expression.
      const narrowed = sql<string[]>`(case when restricted_models is null then ${list}
        else array(select m from unnest(restricted_models) with ordinality as r(m, i) where m = any(${list}) order by i) end)`;
      await store.db
        .updateTable('runs')
        .set({
          restricted_models: narrowed,
          restricted_contexts: sql`case when restricted_contexts @> jsonb_build_array(jsonb_build_object('name', ${context}::text))
            then restricted_contexts
            else coalesce(restricted_contexts, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('name', ${context}::text, 'models', to_jsonb(${narrowed}))) end`,
        })
        .where('id', '=', runId)
        .execute();
    };

    const restriction = async (): Promise<Restriction | null> => {
      const row = await store.db
        .selectFrom('runs')
        .select(['restricted_models', 'restricted_contexts'])
        .where('id', '=', runId)
        .executeTakeFirst();
      if (row?.restricted_models == null) return null;
      // A run that read a restricted context before `runs.restricted_contexts` existed has no contexts.
      return { models: row.restricted_models, contexts: row.restricted_contexts ?? [] };
    };

    const frame: RunFrame = {
      runId,
      accountId: caller.accountId,
      caller,
      workflow,
      signal: runController.signal,
      step: (name, fn, stepOptions) => step(name, fn, stepOptions),
      reserve,
      wait,
      markUnsafe,
      restrictModels,
      restriction,
    };

    let finish: { result: unknown } | { error: { code: ErrorCode; step: string | null; message: string } };
    try {
      const instance = instantiate(workflow);
      const value = await frames.run(frame, () => instance.run(input, ctx));
      checkAbandoned();
      await boundary();
      if (workflow.output !== undefined && !workflow.output.safeParse(value).success) {
        throw new ZelkovaError('internal', 'The result does not match the output schema of the workflow.');
      }
      if (value !== undefined && jsonText(value) === undefined) {
        throw new ZelkovaError('internal', 'The result of the workflow is not JSON.');
      }
      finish = { result: value };
    } catch (raw) {
      if (raw instanceof Abandoned || abandoned?.aborted) throw new Abandoned();
      // Something else ended the run, for example a cancel. It already has its final status.
      // The engine can stop a cancelled run before the notification arrives, so the record decides.
      if (raw instanceof Ended || cancelled.aborted || failedAtWait || (await records.read(runId))?.status === 'cancelled') return;
      const reason = fromNonRetryable(raw);
      const error = toZelkovaError(reason);
      if (!(reason instanceof ZelkovaError)) {
        logger.write({
          kind: 'step',
          name: workflow.name,
          outcome: 'error',
          errorCode: 'internal',
          meta: { scope: 'workflow' },
          ...(reason instanceof Error && reason.stack !== undefined ? { data: { stack: reason.stack } } : {}),
        });
      }
      finish = { error: { code: error.code, step: errorSteps.get(error) ?? null, message: error.message } };
    }
    // A run timeout fails the run, also when the workflow code catches the error.
    if (runTimeout !== null && !('error' in finish && finish.error.code === 'timeout')) {
      finish = { error: { code: 'timeout', step: null, message: (runTimeout as ZelkovaError).message } };
    }

    checkAbandoned();
    // The workflow code can catch the error of a cancel or of a failed wait and return. The run keeps its status.
    if (cancelled.aborted || failedAtWait) return;
    const final = finish;
    await durable.step(FINISH_STEP, async () => {
      if ('result' in final) {
        await records.transition({ id: runId, from: 'running', to: 'succeeded', result: final.result, retentionMs });
      } else {
        await records.transition({ id: runId, from: 'running', to: 'failed', error: final.error, retentionMs });
      }
      return true;
    });
  }

  return { execute };
}
