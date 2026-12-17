import { EventEmitter } from 'node:events';

import type { Browser } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorker } from '../src/worker.js';
import type { WorkerUse } from '../src/worker.js';

// The idle close (#806) and the maximum age (#807) of the worker connection. A fake
// `chromium.connect` gives a fake browser, so the test controls the time with fake timers.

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
function use(settings?: { workerIdleTimeoutMs?: number; workerConnectTimeoutMs?: number; workerMaxAgeMs?: number }): WorkerUse {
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
    const call = worker.hold();
    const first = await call.browser();
    call.end();
    await vi.advanceTimersByTimeAsync(999);
    expect(connects[0]!.browser.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(connects[0]!.browser.closed).toBe(true);
    expect(await worker.hold().browser()).not.toBe(first);
    expect(connects).toHaveLength(2);
  });

  it('a new call before the idle time stops the close', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    const first = worker.hold();
    await first.browser();
    first.end();
    await vi.advanceTimersByTimeAsync(900);
    const call = worker.hold();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connects[0]!.browser.closed).toBe(false);
    call.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connects[0]!.browser.closed).toBe(true);
  });

  it('stays open while one call, for example an open login view, holds it', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    const view = worker.hold();
    await view.browser();
    const operation = worker.hold();
    await operation.browser();
    operation.end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connects[0]!.browser.closed).toBe(false);
    view.end();
    view.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connects[0]!.browser.closed).toBe(true);
  });

  it('gives a call that starts during the close a new connection, not the closed one', async () => {
    const worker = use({ workerIdleTimeoutMs: 1_000 });
    const call = worker.hold();
    const first = await call.browser();
    call.end();
    let finishClose = (): void => {};
    closeGate = new Promise((done) => (finishClose = done));
    await vi.advanceTimersByTimeAsync(1_000);
    // The close of the first browser is still in progress.
    expect(connects[0]!.browser.closed).toBe(true);
    const second = await worker.hold().browser();
    expect(second).not.toBe(first);
    finishClose();
    await vi.advanceTimersByTimeAsync(0);
    // The disconnect of the first browser does not drop the second one.
    expect(await worker.hold().browser()).toBe(second);
    expect(connects).toHaveLength(2);
  });

  it('stays open without browser.workerIdleTimeout, as in 0.11.0, and connects with the default timeout of an older core', async () => {
    const worker = use();
    const call = worker.hold();
    await call.browser();
    call.end();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(connects[0]!.browser.closed).toBe(false);
    expect(connects[0]!.timeout).toBe(30_000);
    // Without browser.workerMaxAge, a call after a day uses the same connection.
    await worker.hold().browser();
    expect(connects).toHaveLength(1);
  });

  it('keeps the connection open for an idle time above the limit of a Node.js timer', async () => {
    const worker = use({ workerIdleTimeoutMs: 30 * 24 * 60 * 60 * 1_000 });
    const call = worker.hold();
    await call.browser();
    call.end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connects[0]!.browser.closed).toBe(false);
  });

  it('connects with browser.workerConnectTimeout', async () => {
    const worker = use({ workerConnectTimeoutMs: 90_000 });
    await worker.browser();
    expect(connects[0]!.timeout).toBe(90_000);
  });
});

describe('the maximum age of the connection (#807)', () => {
  it('gives a new call after browser.workerMaxAge a new connection, and closes the old one after its last call', async () => {
    const worker = use({ workerMaxAgeMs: 1_000 });
    const view = worker.hold();
    const first = await view.browser();
    await vi.advanceTimersByTimeAsync(999);
    const early = worker.hold();
    expect(await early.browser()).toBe(first);
    early.end();
    await vi.advanceTimersByTimeAsync(1);
    const call = worker.hold();
    const second = await call.browser();
    expect(second).not.toBe(first);
    // The open login view keeps the old connection, and the call keeps its own one.
    expect(await view.browser()).toBe(first);
    expect(await call.browser()).toBe(second);
    call.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(connects[0]!.browser.closed).toBe(false);
    view.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(connects[0]!.browser.closed).toBe(true);
    expect(connects[1]!.browser.closed).toBe(false);
    expect(connects).toHaveLength(2);
  });

  it('closes an old connection at the end of its last call', async () => {
    const worker = use({ workerMaxAgeMs: 1_000 });
    const call = worker.hold();
    await call.browser();
    await vi.advanceTimersByTimeAsync(1_000);
    call.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(connects[0]!.browser.closed).toBe(true);
  });

  it('closes the idle new connection after browser.workerIdleTimeout', async () => {
    const worker = use({ workerMaxAgeMs: 1_000, workerIdleTimeoutMs: 5_000 });
    const view = worker.hold();
    await view.browser();
    await vi.advanceTimersByTimeAsync(1_000);
    const call = worker.hold();
    await call.browser();
    call.end();
    view.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(connects[0]!.browser.closed).toBe(true);
    expect(connects[1]!.browser.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connects[1]!.browser.closed).toBe(true);
  });

  it('closes both connections at the release', async () => {
    const worker = use({ workerMaxAgeMs: 1_000 });
    const view = worker.hold();
    await view.browser();
    await vi.advanceTimersByTimeAsync(1_000);
    await worker.hold().browser();
    await worker.release();
    expect(connects.map((connect) => connect.browser.closed)).toEqual([true, true]);
  });

  it('gives the call a new connection at reconnect, and no new call gets the lost one', async () => {
    const worker = use();
    const call = worker.hold();
    const first = await call.browser();
    const second = await call.reconnect();
    expect(second).not.toBe(first);
    expect(await call.browser()).toBe(second);
    expect(await worker.hold().browser()).toBe(second);
    expect(connects[0]!.browser.closed).toBe(true);
  });
});
