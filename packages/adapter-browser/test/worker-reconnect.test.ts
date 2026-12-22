import type { BrowserConnectionAdapter } from '@zelkovajs/adapter-kit/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserAdapter } from '../src/index.js';
import type { BrowserAdapterConfig } from '../src/index.js';
import { memoryPort } from './support/port.js';

// The one reconnect at `newContext` (#807). A fake `chromium.connect` gives a browser that
// lost its connection, but that the adapter did not drop yet: the race at a platform close.

/** For each connect, true gives a browser that lost its connection. */
const lost: boolean[] = [];
let connects = 0;

vi.mock('playwright-core', () => ({
  errors: { TimeoutError: class extends Error {} },
  chromium: {
    connect: vi.fn(async () => {
      const broken = lost[connects] ?? false;
      connects += 1;
      const page = { goto: async () => null, on: () => {}, once: () => {}, isClosed: () => false };
      const context = {
        newPage: async () => page,
        newCDPSession: async () => ({ send: async () => ({}), on: () => {} }),
        storageState: async () => ({ cookies: [], origins: [] }),
        close: async () => {},
      };
      return {
        version: () => '140.0.0.0',
        isConnected: () => !broken,
        on: () => {},
        close: async () => {},
        newContext: async () => {
          if (broken) throw new Error('browser.newContext: Target page, context or browser has been closed');
          return context;
        },
      };
    }),
  },
}));

@BrowserAdapter({ kind: 'test-reconnect' })
class SiteAdapter {
  async isLoggedIn(): Promise<boolean> {
    return true;
  }
}

const adapters: BrowserConnectionAdapter[] = [];
let url = 0;

/** A bound adapter on a new worker URL, so each test has its own shared connection. */
function driver() {
  url += 1;
  const made = new (SiteAdapter as unknown as new (config: BrowserAdapterConfig) => BrowserConnectionAdapter)({
    connection: 'portal',
    origins: ['https://portal.example'],
    loginUrl: 'https://portal.example/login',
  });
  adapters.push(made);
  return made.bind(memoryPort(null), { url: `ws://worker-${url}/`, secret: 'a'.repeat(64) }, { maxDownloadBytes: 1024 });
}

afterEach(async () => {
  for (const made of adapters.splice(0)) await made.close();
  lost.length = 0;
  connects = 0;
});

describe('the reconnect at newContext (#807)', () => {
  it('connects again once when the browser lost its connection before newContext', async () => {
    lost.push(true, false);
    expect(await driver().check({ cookies: [], origins: [] })).toEqual({ cookies: [], origins: [] });
    expect(connects).toBe(2);
  });

  it('connects again once for a login view', async () => {
    lost.push(true, false);
    const view = await driver().openLoginView(null, { width: 640, height: 480 });
    await view.close();
    expect(connects).toBe(2);
  });

  it('does not connect a second time when the new browser fails too', async () => {
    lost.push(true, true, false);
    await expect(driver().check({ cookies: [], origins: [] })).rejects.toMatchObject({ code: 'source_unavailable', details: { reason: 'connection_failed' } });
    expect(connects).toBe(2);
  });
});
