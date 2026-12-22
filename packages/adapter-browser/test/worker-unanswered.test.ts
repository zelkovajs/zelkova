import type { BrowserConnectionAdapter } from '@zelkovajs/adapter-kit/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { BrowserAdapter, BrowserOperation } from '../src/index.js';
import type { BrowserAdapterConfig } from '../src/index.js';
import { memoryPort } from './support/port.js';

// The limit on the wait for newContext (#870). On a half-open WebSocket, Playwright gets
// no answer and sees no disconnect. A fake `chromium.connect` gives such a browser: its
// newContext waits until a close of the browser.

/** For each connect: `ok` answers, `hang` never answers, `late` answers only at `answerLate`. */
type Mode = 'ok' | 'hang' | 'late';
const modes: Mode[] = [];
let connects = 0;
/** The number of contexts that closed. */
let closedContexts = 0;
let answerLate: (() => void) | null = null;

const CLOSED = 'browser.newContext: Target page, context or browser has been closed';

vi.mock('playwright-core', () => ({
  errors: { TimeoutError: class extends Error {} },
  chromium: {
    connect: vi.fn(async () => {
      const mode = modes[connects] ?? 'ok';
      connects += 1;
      let connected = true;
      let closed = false;
      const onDisconnect: (() => void)[] = [];
      const waiting: ((error: Error) => void)[] = [];
      const page = { goto: async () => null, on: () => {}, once: () => {}, isClosed: () => false };
      const context = {
        newPage: async () => page,
        newCDPSession: async () => ({ send: async () => ({}), on: () => {} }),
        storageState: async () => ({ cookies: [], origins: [] }),
        close: async () => {
          closedContexts += 1;
        },
      };
      return {
        version: () => '140.0.0.0',
        isConnected: () => connected,
        on: (event: string, listener: () => void) => {
          if (event === 'disconnected') onDisconnect.push(listener);
        },
        // As in Playwright: a close ends at once, also on a dead socket, and each wait
        // fails. The wait fails before isConnected() gives false.
        close: async () => {
          if (closed) return;
          closed = true;
          for (const reject of waiting.splice(0)) reject(new Error(CLOSED));
          await new Promise((resolve) => setTimeout(resolve, 0));
          connected = false;
          for (const listener of onDisconnect) listener();
        },
        newContext: () => {
          if (closed) return Promise.reject(new Error(CLOSED));
          if (mode === 'ok') return Promise.resolve(context);
          return new Promise((resolve, reject) => {
            if (mode === 'late') answerLate = () => resolve(context);
            else waiting.push(reject);
          });
        },
      };
    }),
  },
}));

@BrowserAdapter({ kind: 'test-unanswered' })
class SiteAdapter {
  async isLoggedIn(): Promise<boolean> {
    return true;
  }

  @BrowserOperation({ input: z.object({}), effect: 'read' })
  async read(): Promise<{ ok: true }> {
    return { ok: true };
  }
}

const WAIT_MS = 100;
const adapters: BrowserConnectionAdapter[] = [];
let url = 0;

/** A new adapter on a new worker URL, so each test has its own shared connection. */
function made(): BrowserConnectionAdapter {
  url += 1;
  const adapter = new (SiteAdapter as unknown as new (config: BrowserAdapterConfig) => BrowserConnectionAdapter)({
    connection: 'portal',
    origins: ['https://portal.example'],
    loginUrl: 'https://portal.example/login',
  });
  adapters.push(adapter);
  return adapter;
}

function driver(adapter = made()) {
  return adapter.bind(memoryPort({ cookies: [], origins: [] }), { url: `ws://worker-${url}/`, secret: 'a'.repeat(64) }, { maxDownloadBytes: 1024, workerConnectTimeoutMs: WAIT_MS });
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.close();
  modes.length = 0;
  connects = 0;
  closedContexts = 0;
  answerLate = null;
});

describe('the limit on the wait for newContext (#870)', () => {
  it('closes a connection that does not answer, and connects again once', async () => {
    modes.push('hang', 'ok');
    const started = Date.now();
    expect(await driver().check({ cookies: [], origins: [] })).toEqual({ cookies: [], origins: [] });
    expect(connects).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(WAIT_MS - 5);
  });

  it('fails with source_unavailable when the new connection does not answer either', async () => {
    modes.push('hang', 'hang', 'ok');
    await expect(driver().check({ cookies: [], origins: [] })).rejects.toMatchObject({ code: 'source_unavailable', details: { reason: 'connection_failed' } });
    expect(connects).toBe(2);
  });

  it('gives the next call a new connection after the failure', async () => {
    modes.push('hang', 'hang', 'ok');
    const bound = driver();
    await expect(bound.check({ cookies: [], origins: [] })).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(await bound.check({ cookies: [], origins: [] })).toEqual({ cookies: [], origins: [] });
    expect(connects).toBe(3);
  });

  it('connects again once for a login view', async () => {
    modes.push('hang', 'ok');
    const view = await driver().openLoginView(null, { width: 640, height: 480 });
    await view.close();
    expect(connects).toBe(2);
  });

  it('uses the default of 30 s when the core sends no browser.workerConnectTimeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      modes.push('hang', 'ok');
      const bound = made().bind(memoryPort(null), { url: `ws://worker-${url}/`, secret: 'a'.repeat(64) }, { maxDownloadBytes: 1024 });
      const pending = bound.check({ cookies: [], origins: [] });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(connects).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ cookies: [], origins: [] });
      expect(connects).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends an operation at once at an abort during the wait', async () => {
    modes.push('hang');
    const adapter = made();
    driver(adapter);
    const controller = new AbortController();
    const pending = adapter.execute('read', {}, { signal: controller.signal, idempotencyKey: 'test:abort' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(connects).toBe(1);
  });

  it('closes a context that comes after an abort', async () => {
    modes.push('late');
    const adapter = made();
    driver(adapter);
    const controller = new AbortController();
    const pending = adapter.execute('read', {}, { signal: controller.signal, idempotencyKey: 'test:late' });
    while (answerLate === null) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    answerLate();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closedContexts).toBe(1);
  });
});
