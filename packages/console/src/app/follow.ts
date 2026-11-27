import { isFinished } from './api.js';
import type { RunView } from './api.js';

/** The `?wait=` of each long poll, in seconds. The server answers at most 30 seconds later. */
export const FOLLOW_WAIT_SECONDS = 30;
/**
 * The `?wait=` of each poll while the run is `queued`, in seconds. `runs.settle` does
 * not answer when a run starts, so a long poll would show the start up to 30 seconds late.
 */
export const QUEUED_WAIT_SECONDS = 1;
/** The pause after a long poll that came back at once without a change, for example for a waiting run. */
export const QUICK_ANSWER_PAUSE_MS = 2_000;
/** A long poll that comes back faster than this, without a change, counts as a quick answer. */
export const QUICK_ANSWER_MS = 500;
/** The pause after a failed long poll. */
export const ERROR_PAUSE_MS = 5_000;

export interface FollowOptions {
  /** The run as the page knows it now. */
  initial: RunView;
  /** Reads the run with `GET /v1/runs/<id>?wait=<seconds>`. */
  read(waitSeconds: number, signal: AbortSignal): Promise<RunView>;
  /** Receives each run that a long poll returned. */
  onRun(run: RunView): void;
  /** Receives each failure. Return `'stop'` to end the loop, for example after a `401`. */
  onError(error: unknown): 'stop' | 'retry';
  signal: AbortSignal;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

/**
 * Follows a run until it finishes. SPECS.md, section "Console", part "Following a
 * run": the page loops on `GET /v1/runs/<id>?wait=30` while the run is unfinished.
 * While the run is `queued`, the page uses `?wait=1`, so the start shows within a second.
 * The loop ends when the run finishes, when `onError` returns `'stop'`, or when the
 * signal aborts.
 */
export async function followRun(options: FollowOptions): Promise<void> {
  const { signal } = options;
  let status = options.initial.status;
  while (!signal.aborted && !isFinished(status)) {
    const started = options.now();
    try {
      const run = await options.read(status === 'queued' ? QUEUED_WAIT_SECONDS : FOLLOW_WAIT_SECONDS, signal);
      if (signal.aborted) return;
      options.onRun(run);
      const quick = options.now() - started < QUICK_ANSWER_MS;
      const same = run.status === status;
      status = run.status;
      if (!isFinished(status) && quick && same) await options.sleep(QUICK_ANSWER_PAUSE_MS, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (options.onError(error) === 'stop') return;
      try {
        await options.sleep(ERROR_PAUSE_MS, signal);
      } catch {
        return;
      }
    }
  }
}
