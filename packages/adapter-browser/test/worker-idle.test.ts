import { EventEmitter } from 'node:events';

import type { Browser } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorker } from '../src/worker.js';
import type { WorkerUse } from '../src/worker.js';

// The idle close of the worker connection (#806). A fake `chromium.connect` gives a fake
// browser, so the test controls the time with fake timers.

interface FakeBrowser extends EventEmitter {
  closed: boolean;
}

const connects: Array<{ timeout: number; browser: FakeBrowser }> = [];
/** While this promise is set, each close waits for it. */
let closeGate: Promise<void> | null = null;

vi.mock('playwright-core', () => ({
  chromium: {
    connect: vi.fn(async (_url: string, options: { timeout: number }) => {
      const browser = Object.assign(new EventEmitter(), { closed: false }) as FakeBrowser;
      (browser as unknown as { close(): Promise<void> }).close = async () => {
        browser.closed = true;
        await closeGate;
        browser.emit('disconnected');
      };
      connects.push({ timeout: options.timeout, browser });
      return browser as unknown as Browser;
    }),
  },
}));

let url = 0;
const uses: WorkerUse[] = [];

/** A use of a new worker, so each test has its own shared connection. */
function use(settings?: { workerIdleTimeoutMs?: number; workerConnectTimeoutMs?: number }): WorkerUse {
  url += 1;
  const made = useWorker({ url: `ws://worker-${url}/`, secret: 'a'.repeat(64) }, settings);
  uses.push(made);
  return made;
}

beforeEach(() => {
  connects.length = 0;
  closeGate = null;
  vi.useFakeTimers();
});

afterEach(async () => {
  closeGate = null;
  for (const made of uses.splice(0)) await made.release();
  vi.useRealTimers();
});

describe('the connection to the browser worker', () => {
  it('closes after browser.workerIdleTimeout with no call, and the next call connects again', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    const end = worker.hold();
    const first = await worker.browser();
    end();
    await vi.advanceTimersByTimeAsync(999);
    expect(connects[0]!.browser.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(connects[0]!.browser.closed).toBe(true);
    worker.hold();
    expect(await worker.browser()).not.toBe(first);
    expect(connects).toHaveLength(2);
  });

  it('a new call before the idle time stops the close', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    worker.hold()();
    await worker.browser();
    await vi.advanceTimersByTimeAsync(900);
    const end = worker.hold();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connects[0]!.browser.closed).toBe(false);
    end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connects[0]!.browser.closed).toBe(true);
  });

  it('stays open while one call, for example an open login view, holds it', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    const endView = worker.hold();
    await worker.browser();
    const endOperation = worker.hold();
    endOperation();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connects[0]!.browser.closed).toBe(false);
    endView();
    endView();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connects[0]!.browser.closed).toBe(true);
  });

  it('gives a call that starts during the close a new connection, not the closed one', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    const end = worker.hold();
    const first = await worker.browser();
    end();
    let finishClose = (): void => {};
    closeGate = new Promise((done) => (finishClose = done));
    await vi.advanceTimersByTimeAsync(1_000);
    // The close of the first browser is still in progress.
    expect(connects[0]!.browser.closed).toBe(true);
    worker.hold();
    const second = await worker.browser();
    expect(second).not.toBe(first);
    finishClose();
    await vi.advanceTimersByTimeAsync(0);
    // The disconnect of the first browser does not drop the second one.
    expect(await worker.browser()).toBe(second);
    expect(connects).toHaveLength(2);
  });

  it('stays open without browser.workerIdleTimeout, as in 0.11.0, and connects with the default timeout of an older core', async () => {
    const worker = use();
    worker.hold()();
    await worker.browser();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(connects[0]!.browser.closed).toBe(false);
    expect(connects[0]!.timeout).toBe(30_000);
  });

  it('keeps the connection open for an idle time above the limit of a Node.js timer', async () => {
    const worker = use({ workerIdleTimeoutMs: 30 * 24 * 60 * 60 * 1_000 });
    worker.hold()();
    await worker.browser();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connects[0]!.browser.closed).toBe(false);
  });

    it('connects with browser.workerConnectTimeout', async () => {
    const worker = use({ workerConnectTimeoutMs: 90_000 });
    await worker.browser();
    expect(connects[0]!.timeout).toBe(90_000);
  });
});
