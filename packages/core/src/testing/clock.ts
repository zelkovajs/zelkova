import type { Clock, RunId, Timer } from '../contracts/index.js';
import { runHooks } from '../runtime/index.js';

/** One timer or sleep of a `TestClock`. */
interface Entry {
  at: number;
  /** The order of creation. Two entries with the same time fire in this order. */
  seq: number;
  fire(): void;
  /** The run that sleeps, for a sleep inside a run. A test does not wait out such a sleep. */
  runId: RunId | undefined;
}

/**
 * A `Clock` that a test controls. Time moves only when the testing module moves it.
 * The testing module gives the clock to each module of the application.
 *
 * In milestone 1, a sleep inside a run is always a retry backoff: of a step, or of a
 * model call. The testing module moves the clock past such a sleep without a request
 * from the test.
 */
export class TestClock implements Clock {
  #now: number;
  #seq = 0;
  readonly #entries = new Set<Entry>();
  readonly #changed: () => void;

  /**
   * @param start the first time, in milliseconds since the epoch.
   * @param changed called when a sleep inside a run starts or stops.
   */
  constructor(start: number, changed: () => void = () => {}) {
    this.#now = start;
    this.#changed = changed;
  }

  now(): Date {
    return new Date(this.#now);
  }

  setTimeout(callback: () => void, ms: number): Timer {
    const entry = this.#add(ms, callback, undefined);
    return { cancel: () => this.#entries.delete(entry) };
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const runId = currentRunId();
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = (): void => {
        this.#entries.delete(entry);
        if (runId !== undefined) this.#changed();
        reject(signal?.reason);
      };
      const entry = this.#add(
        ms,
        () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        runId,
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      if (runId !== undefined) this.#changed();
    });
  }

  /** The current time in milliseconds. */
  get ms(): number {
    return this.#now;
  }

  /** True if the run waits in a sleep of this clock. */
  sleeping(runId: RunId): boolean {
    for (const entry of this.#entries) if (entry.runId === runId) return true;
    return false;
  }

  /** The time of the first sleep inside a run, or `undefined` if no run sleeps. */
  nextSleep(): number | undefined {
    let first: number | undefined;
    for (const entry of this.#entries) {
      if (entry.runId !== undefined && (first === undefined || entry.at < first)) first = entry.at;
    }
    return first;
  }

  /**
   * Fires the first timer or sleep, if its time is `limit` or earlier. The clock moves
   * to the time of the entry. Returns false if no entry is due by `limit`.
   */
  fireNext(limit: number): boolean {
    let first: Entry | undefined;
    for (const entry of this.#entries) {
      if (first === undefined || entry.at < first.at || (entry.at === first.at && entry.seq < first.seq)) first = entry;
    }
    if (first === undefined || first.at > limit) return false;
    this.#entries.delete(first);
    this.#now = Math.max(this.#now, first.at);
    if (first.runId !== undefined) this.#changed();
    first.fire();
    return true;
  }

  /** Moves the clock forward to `ms`. It never moves back. */
  moveTo(ms: number): void {
    this.#now = Math.max(this.#now, ms);
  }

  #add(ms: number, fire: () => void, runId: RunId | undefined): Entry {
    const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const entry: Entry = { at: this.#now + delay, seq: (this.#seq += 1), fire, runId };
    this.#entries.add(entry);
    return entry;
  }
}

/** The run of the code that calls the clock, or `undefined` outside a run. */
function currentRunId(): RunId | undefined {
  try {
    return runHooks.current().runId;
  } catch {
    return undefined;
  }
}
