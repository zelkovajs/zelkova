import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

import { ERROR_RULES, ZelkovaError, isErrorCode, noMetrics, parseDuration, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Caller, ErrorCode, OutputLine, RunId } from '../contracts/index.js';
import { withLogScope } from '../logger/index.js';
import type { EncContext } from '../store/index.js';

import type { ExecutorHost } from './executor.js';
import type { RunHooks, ToolCaller } from './hooks.js';
import type { InstanceLimiter } from './limiter.js';
import { FINISHED_STATUSES } from './records.js';
import type { WorkflowDefinition } from './registry.js';
import { fromNonRetryable } from './workflow.js';
import type { StepOptions, WorkflowContext, WorkflowInstance } from './workflow.js';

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
   * Aborts when the engine abandons this execution, as at a crash. The execution then
   * stops at once and saves nothing more. The engine runs the wrapper again later.
   */
  abandoned?: AbortSignal;
}

/** The value that DBOS saves for one attempt of a step. It holds only ciphertext and safe metadata. */
export type AttemptOutcome =
  | { ok: string }
  | { error: { code: ErrorCode; message: string; details?: Record<string, unknown>; scope?: 'step' | 'run' } };

/** The bookkeeping steps of the wrapper. A user step always has `#<attempt>` in its engine name, so the names never collide. */
export const START_STEP = '$start';
export const FINISH_STEP = '$finish';

/** The jitter of a retry backoff: ±20%. */
export const BACKOFF_JITTER = 0.2;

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
  /** Set inside a step. */
  current?: { name: string; signal: AbortSignal };
}

const frames = new AsyncLocalStorage<RunFrame>();

/** The error of an abandoned execution. It never reaches the run record. */
class Abandoned extends Error {}

function currentFrame(what: string): RunFrame {
  const frame = frames.getStore();
  if (frame === undefined) throw new ZelkovaError('internal', `${what} works only inside a run.`);
  return frame;
}

function later(what: string): never {
  throw new ZelkovaError('internal', `${what} arrives in a later milestone of Zelkova.`);
}

/**
 * The `RunHooks` of the runtime, for the tools module and the LLM provider. `current`,
 * `subStep`, `reserveStep` and `autoApproved` work in this version. The other hooks arrive in milestone 2.
 */
export const runHooks: RunHooks = {
  current() {
    const frame = currentFrame('RunHooks.current');
    return {
      runId: frame.runId,
      accountId: frame.accountId,
      caller: frame.caller,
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
  markUnsafe: () => later('RunHooks.markUnsafe'),
  approval: () => later('RunHooks.approval'),
  restrictModels: () => later('RunHooks.restrictModels'),
  restrictedModels: () => later('RunHooks.restrictedModels'),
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

    const free = await limiter.acquire();
    try {
      await withLogScope({ runId, accountId: row.caller_account_id as AccountId }, () =>
        access.scope(() => executeWith(runId, durable, workflow, row)),
      );
    } catch (error) {
      if (error instanceof Abandoned || durable.abandoned?.aborted) return;
      throw error;
    } finally {
      free();
    }
  }

  async function executeWith(
    runId: RunId,
    durable: Durable,
    workflow: WorkflowDefinition,
    row: NonNullable<Awaited<ReturnType<typeof records.read>>>,
  ): Promise<void> {
    const retentionMs = workflow.retentionMs ?? settings.defaultRetentionMs;
    const timeoutMs = workflow.timeoutMs ?? settings.defaultRunTimeoutMs;

    // Step 1 of "Running a run": queued to running, in a step.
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
      if (used.has(name)) throw new ZelkovaError('internal', `The run uses the step name "${name}" twice.`, { step: name });
      used.add(name);
    };
    const errorSteps = new WeakMap<object, string>();

    const step = async <T>(name: string, fn: () => Promise<T>, stepOptions: StepOptions = {}): Promise<T> => {
      checkAbandoned();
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
      for (let n = 1; ; n += 1) {
        await boundary().catch(tagged);
        const attemptName = `${name}#${n}`;
        const outcome = await durable.step(attemptName, () => attempt(name, attemptName, n, attempts, fn, stepTimeoutMs));
        checkAbandoned();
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
        const message = await store.crypto.decrypt<string>(
          Buffer.from(failure.message, 'base64'),
          stepEncContext(runId, attemptName, 'step-error'),
        );
        const rule = ERROR_RULES[failure.code].retry;
        const retryable = rule === 'always' || (rule === 'step-timeout' && failure.scope === 'step');
        if (!retryable || n >= attempts) {
          const error = new ZelkovaError(failure.code, message, failure.details);
          errorSteps.set(error, name);
          throw error;
        }
        await durable.sleep(backoffMs(n, retry.backoff ?? 'exponential', initialMs, maxMs, failure.details));
      }
    };

    /** One attempt: the body of one engine step. It never throws for an error of `fn`. */
    const attempt = async <T>(
      name: string,
      attemptName: string,
      n: number,
      attempts: number,
      fn: () => Promise<T>,
      stepTimeoutMs: number,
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
      try {
        const frame = frames.getStore();
        const body = frames.run({ ...frame!, current: { name, signal: controller.signal } }, fn);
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
      const willRetry =
        failure !== undefined &&
        failure.scope !== 'run' &&
        n < attempts &&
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
      waitForInput: () => later('ctx.waitForInput'),
      tools: options.tools?.(runId) ?? noTools,
    };

    const frame: RunFrame = {
      runId,
      accountId: caller.accountId,
      caller,
      workflow,
      signal: runController.signal,
      step: (name, fn, stepOptions) => step(name, fn, stepOptions),
      reserve,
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
