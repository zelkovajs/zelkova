import { connect, createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';

import type { BrowserConnectionAdapter } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';
import type { BrowserServer } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserAdapter } from '../src/index.js';
import type { BrowserAdapterConfig } from '../src/index.js';
import { memoryPort } from './support/port.js';
import { hasChromium } from './support/worker.js';

// A real half-open WebSocket (#870). A relay between the adapter and a Playwright
// server can freeze a socket: the relay then drops each byte of it and closes nothing,
// as a platform does that ends a request without a close.

@BrowserAdapter({ kind: 'test-half-open' })
class SiteAdapter {
  async isLoggedIn(): Promise<boolean> {
    return true;
  }
}

describe.skipIf(!hasChromium())('a half-open WebSocket to the worker (#870)', () => {
  let server: BrowserServer;
  let relay: Server;
  let url: string;
  /** Each client socket of the relay. */
  const sockets = new Set<Socket>();
  /** The client sockets that drop each byte. */
  const frozen = new Set<Socket>();

  beforeAll(async () => {
    server = await chromium.launchServer({ headless: true });
    const target = new URL(server.wsEndpoint());
    process.env['ZELKOVA_DEBUG_878'] = '1';
    console.error('DEBUG 878 endpoint:', server.wsEndpoint());
    relay = createServer((client) => {
      sockets.add(client);
      const upstream = connect(Number(target.port), target.hostname);
      console.error('DEBUG 878 relay connection', sockets.size);
      upstream.on('error', (error) => console.error('DEBUG 878 upstream error:', error));
      upstream.on('close', () => console.error('DEBUG 878 upstream close'));
      client.on('data', (data: Buffer) => {
        if (!frozen.has(client)) upstream.write(data);
      });
      upstream.on('data', (data: Buffer) => {
        if (!frozen.has(client)) client.write(data);
      });
      client.on('error', () => {});
      upstream.on('error', () => {});
      client.on('close', () => {
        sockets.delete(client);
        upstream.destroy();
      });
    });
    await new Promise<void>((done) => relay.listen(0, '127.0.0.1', done));
    url = `ws://127.0.0.1:${(relay.address() as AddressInfo).port}${target.pathname}`;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    relay?.close();
    await server?.close();
  });

  it('closes the dead connection and connects again, so the call does not hang', async () => {
    const adapter = new (SiteAdapter as unknown as new (config: BrowserAdapterConfig) => BrowserConnectionAdapter)({
      connection: 'portal',
      origins: ['https://portal.example'],
      loginUrl: 'https://portal.example/login',
    });
    try {
      // The limit also covers each connect, and a connect on a busy runner can take more
      // than 1 s (#875). So the limit is 5 s.
      const driver = adapter.bind(memoryPort(null), { url, secret: 'a'.repeat(64) }, { maxDownloadBytes: 1024, workerConnectTimeoutMs: 5_000 });
      const state = { cookies: [], origins: [] };
      expect(await driver.check(state)).toEqual(state);
      // The kept connection now gets no answer, and its socket stays open.
      for (const socket of sockets) frozen.add(socket);
      const started = Date.now();
      expect(await driver.check(state)).toEqual(state);
      expect(Date.now() - started).toBeLessThan(30_000);
    } finally {
      await adapter.close();
    }
  }, 60_000);
});
