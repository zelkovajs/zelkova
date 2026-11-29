import { describe, expect, it } from 'vitest';

import { systemClock } from '../../src/contracts/clock.js';

describe('systemClock', () => {
  it('returns the current time', () => {
    const before = Date.now();
    const now = systemClock.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it('runs a timer callback, and a cancelled timer does not run', async () => {
    const calls: string[] = [];
    systemClock.setTimeout(() => calls.push('kept'), 1);
    systemClock.setTimeout(() => calls.push('cancelled'), 1).cancel();
    await systemClock.sleep(20);
    expect(calls).toEqual(['kept']);
  });

  it('rejects sleep when the signal aborts', async () => {
    const controller = new AbortController();
    const sleep = systemClock.sleep(10_000, controller.signal);
    controller.abort(new Error('stop'));
    await expect(sleep).rejects.toThrow('stop');
  });
});
