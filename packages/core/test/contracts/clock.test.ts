import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_TIMER_MS, systemClock } from '../../src/contracts/clock.js';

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

  describe('a time above the timer limit of Node.js (#808)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('caps the time of setTimeout, so the callback does not run at once', () => {
      const spy = vi.spyOn(globalThis, 'setTimeout');
      const callback = vi.fn();
      // 30 days: Node.js runs a timer with this time after 1 ms.
      systemClock.setTimeout(callback, 30 * 24 * 60 * 60 * 1000).cancel();
      expect(spy).toHaveBeenCalledWith(callback, MAX_TIMER_MS);
    });

    it('caps the time of sleep', () => {
      const spy = vi.spyOn(globalThis, 'setTimeout');
      const controller = new AbortController();
      const sleep = systemClock.sleep(30 * 24 * 60 * 60 * 1000, controller.signal);
      expect(spy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_MS);
      controller.abort(new Error('stop'));
      return expect(sleep).rejects.toThrow('stop');
    });

    it('keeps a shorter time', () => {
      const spy = vi.spyOn(globalThis, 'setTimeout');
      const callback = vi.fn();
      systemClock.setTimeout(callback, 5_000).cancel();
      expect(spy).toHaveBeenCalledWith(callback, 5_000);
    });
  });
});
