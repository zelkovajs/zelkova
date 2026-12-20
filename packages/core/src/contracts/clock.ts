/** A timer that a `Clock` started. */
export interface Timer {
  /** Stops the timer. The callback does not run. Has no effect after the callback ran. */
  cancel(): void;
}

/**
 * The one source of the current time. No module reads the system time directly.
 * Each module takes a `Clock`, so the testing module can replace it.
 */
export interface Clock {
  /** The current time. */
  now(): Date;
  /** Runs the callback once, after `ms` milliseconds. */
  setTimeout(callback: () => void, ms: number): Timer;
  /** Resolves after `ms` milliseconds. If the signal aborts, rejects with the abort reason. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The longest time of a Node.js timer. Node.js runs a timer with a longer time after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The time for a Node.js timer: `ms`, but not more than `MAX_TIMER_MS`. A longer time then waits about 24.8 days. */
export function timerMs(ms: number): number {
  return Math.min(ms, MAX_TIMER_MS);
}

/** A `Clock` that reads the system time and uses the timers of Node.js. */
export const systemClock: Clock = {
  now: () => new Date(),
  setTimeout(callback, ms) {
    const handle = setTimeout(callback, timerMs(ms));
    return { cancel: () => clearTimeout(handle) };
  },
  sleep(ms, signal) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = (): void => {
        clearTimeout(handle);
        reject(signal?.reason);
      };
      const handle = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, timerMs(ms));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  },
};
