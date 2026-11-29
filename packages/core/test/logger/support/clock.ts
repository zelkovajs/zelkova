import type { Clock, Timer } from '../../../src/contracts/index.js';

/** A `Clock` that moves only when a test calls `advance`. */
export interface ManualClock extends Clock {
  /** Moves the time forward, and runs each timer that falls due, in time order. */
  advance(ms: number): void;
}

export function manualClock(start = new Date('2026-11-26T00:00:00.000Z')): ManualClock {
  let now = start.getTime();
  let seq = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();

  const setTimer = (callback: () => void, ms: number): Timer => {
    const id = seq++;
    timers.set(id, { due: now + Math.max(0, ms), callback });
    return { cancel: () => timers.delete(id) };
  };

  return {
    now: () => new Date(now),
    setTimeout: setTimer,
    sleep(ms, signal) {
      return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const timer = setTimer(resolve, ms);
        signal?.addEventListener('abort', () => {
          timer.cancel();
          reject(signal.reason);
        }, { once: true });
      });
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next: [number, { due: number; callback: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].due <= end && (next === undefined || entry[1].due < next[1].due)) next = entry;
        }
        if (next === undefined) break;
        timers.delete(next[0]);
        now = next[1].due;
        next[1].callback();
      }
      now = end;
    },
  };
}
