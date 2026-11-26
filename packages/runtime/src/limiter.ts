/**
 * The instance limit of SPECS.md, section "Router and runs", part "4. Behavior". The
 * engine limits each queue on its own, so all the queues of the instance share this
 * one limiter. A run takes a place before its first step and gives it back at the end.
 */
export interface InstanceLimiter {
  /** Resolves when the run has a place. Waiters get a place in the order of their calls. */
  acquire(): Promise<() => void>;
  /** The number of places in use. */
  running(): number;
}

export function createInstanceLimiter(max: number): InstanceLimiter {
  let used = 0;
  const waiters: Array<() => void> = [];

  const release = (): void => {
    const next = waiters.shift();
    // The place goes straight to the next waiter, so `used` does not change.
    if (next !== undefined) next();
    else used -= 1;
  };

  const place = (): (() => void) => {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      release();
    };
  };

  return {
    acquire() {
      if (used < max) {
        used += 1;
        return Promise.resolve(place());
      }
      return new Promise((resolve) => waiters.push(() => resolve(place())));
    },
    running: () => used,
  };
}
