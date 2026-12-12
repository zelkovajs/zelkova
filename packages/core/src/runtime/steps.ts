import { ERROR_RULES, isErrorCode } from '../contracts/index.js';
import type { ErrorCode, StepView } from '../contracts/index.js';
import { LOST, unlessLost } from '../store/index.js';
import type { SystemStore } from '../store/index.js';

import { FINISH_STEP, stepEncContext } from './execution.js';
import type { AttemptOutcome } from './execution.js';
import type { EngineStep } from './executor.js';
import { FINISHED_STATUSES } from './records.js';
import type { RunRow } from './records.js';

/**
 * The engine name of one attempt of a user step: `<name>#<n>`. The names of the
 * wrapper's own steps start with `$`, and the names of the engine's own steps, such as
 * `DBOS.sleep`, have no `#<n>` at the end.
 */
const ATTEMPT_NAME = /^(.+)#([1-9][0-9]*)$/;

interface Attempt {
  /** The engine name: `<name>#<n>`. */
  engineName: string;
  outcome: AttemptOutcome;
  startedAtMs: number | undefined;
  completedAtMs: number | undefined;
}

/** The step name of an engine step that is an attempt of a user step, or `undefined`. */
function stepNameOf(step: EngineStep): string | undefined {
  if (step.name.startsWith('$')) return undefined;
  const match = ATTEMPT_NAME.exec(step.name);
  return match === null ? undefined : match[1];
}

/** True if the value has the form that the wrapper saves for an attempt. */
function isOutcome(value: unknown): value is AttemptOutcome {
  if (typeof value !== 'object' || value === null) return false;
  if ('ok' in value) return typeof value.ok === 'string';
  if (!('error' in value)) return false;
  const error = value.error as { code?: unknown } | null;
  return typeof error === 'object' && error !== null && typeof error.code === 'string' && isErrorCode(error.code);
}

/**
 * True if the wrapper moved past the step: a later attempt of a different step, a wait
 * or the end of the run follows it. The engine's own sleeps and receives do not count.
 */
function isProgress(step: EngineStep): boolean {
  return stepNameOf(step) !== undefined || step.name.startsWith('$wait:') || step.name === FINISH_STEP;
}

/** True if the wrapper retries a step after this error: the rule of `ctx.step`. */
function isRetried(error: { code: ErrorCode; scope?: 'step' | 'run' }): boolean {
  if (error.scope === 'run') return false;
  const rule = ERROR_RULES[error.code].retry;
  return rule === 'always' || (rule === 'step-timeout' && error.scope === 'step');
}

function iso(ms: number | undefined): string | undefined {
  return ms === undefined || !Number.isFinite(ms) ? undefined : new Date(ms).toISOString();
}

/**
 * Makes the steps of a run from the steps that the engine saved: SPECS.md, section
 * "Router and runs", part "4. Behavior" (Steps of a run). It groups the attempts
 * `<name>#<n>` under the step name and decrypts each result. A lost result shows as
 * `lost: ['result']`. It leaves out the steps
 * that the wrapper adds for its own records, such as `$start`, `$finish` and the steps
 * of a wait, and the engine's own steps, such as a durable sleep.
 *
 * The engine does not save the number of attempts that a step allows. So a step whose
 * last attempt failed with a retried error is `retrying` only while the run is not
 * finished and the wrapper did not move past the step. Else it is `failed`.
 */
export async function stepViews(
  crypto: Pick<SystemStore['crypto'], 'decrypt'>,
  row: Pick<RunRow, 'id' | 'status' | 'created_at'>,
  engineSteps: readonly EngineStep[],
): Promise<StepView[]> {
  const groups = new Map<string, Attempt[]>();
  /** The index in `engineSteps` of the last attempt of each step. */
  const lastIndex = new Map<string, number>();
  engineSteps.forEach((step, index) => {
    const name = stepNameOf(step);
    if (name === undefined || !isOutcome(step.output)) return;
    const attempts = groups.get(name) ?? [];
    attempts.push({ engineName: step.name, outcome: step.output, startedAtMs: step.startedAtMs, completedAtMs: step.completedAtMs });
    groups.set(name, attempts);
    lastIndex.set(name, index);
  });

  const unfinished = !FINISHED_STATUSES.includes(row.status);
  const views: StepView[] = [];
  for (const [name, attempts] of groups) {
    const first = attempts[0]!;
    const last = attempts[attempts.length - 1]!;
    const startedAt = iso(first.startedAtMs ?? first.completedAtMs) ?? row.created_at.toISOString();
    const finishedAt = iso(last.completedAtMs) ?? null;
    if ('ok' in last.outcome) {
      // SPECS.md, section System store, part "A lost master key": a lost result does not fail the steps.
      const result = await unlessLost(crypto.decrypt(Buffer.from(last.outcome.ok, 'base64'), stepEncContext(row.id, last.engineName)));
      const shown = result === LOST ? { lost: ['result' as const] } : { result };
      views.push({ name, status: 'completed', attempts: attempts.length, startedAt, finishedAt, ...shown });
      continue;
    }
    const error = last.outcome.error;
    const passed = engineSteps.slice(lastIndex.get(name)! + 1).some((step) => isProgress(step) && stepNameOf(step) !== name);
    const retrying = unfinished && !passed && isRetried(error);
    views.push({
      name,
      status: retrying ? 'retrying' : 'failed',
      attempts: attempts.length,
      startedAt,
      finishedAt: retrying ? null : finishedAt,
      errorCode: error.code,
    });
  }
  return views;
}
