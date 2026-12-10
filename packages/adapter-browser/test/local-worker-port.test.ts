import type * as Net from 'node:net';
import type { Server } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startLocalWorker } from './support/worker.js';
import type { LocalWorker } from './support/worker.js';

// Issue #654: a different process takes a free port of the worker after the probe closes
// and before the worker listens. The mock does that for the next probes.
const probes = vi.hoisted(() => ({ toTake: 0, takers: [] as Server[] }));

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof Net>();
  const mockCreateServer = ((...args: Parameters<typeof actual.createServer>) => {
    const server = actual.createServer(...args);
    if (probes.toTake === 0) return server;
    probes.toTake -= 1;
    const close = server.close.bind(server);
    server.close = ((callback?: (error?: Error) => void) => {
      const { port } = server.address() as Net.AddressInfo;
      return close((error) => {
        const taker = actual.createServer();
        probes.takers.push(taker);
        taker.listen(port, '127.0.0.1', () => callback?.(error));
      });
    }) as Server['close'];
    return server;
  }) as typeof actual.createServer;
  return { ...actual, createServer: mockCreateServer, default: { ...actual, createServer: mockCreateServer } };
});

const workers: LocalWorker[] = [];

afterEach(async () => {
  probes.toTake = 0;
  for (const worker of workers.splice(0)) await worker.close();
  for (const taker of probes.takers.splice(0)) await new Promise((resolve) => taker.close(resolve));
});

describe('startLocalWorker and a free port that a different process takes', () => {
  it('starts on new free ports when the worker port is in use', async () => {
    // The first probe is the port of the gate. The worker listens on it last.
    probes.toTake = 1;
    const worker = await startLocalWorker();
    workers.push(worker);

    const taken = (probes.takers[0]!.address() as Net.AddressInfo).port;
    expect(worker.settings.url).not.toBe(`ws://127.0.0.1:${taken}/`);
    expect(worker.output()).toContain(`The browser worker is ready on 127.0.0.1:${new URL(worker.settings.url).port}.`);
    expect(worker.output()).not.toContain('EADDRINUSE');
  });

  it('starts on new free ports when the run-server port is in use', async () => {
    // The third probe is the port of run-server. The worker starts run-server first.
    probes.toTake = 3;
    const worker = await startLocalWorker();
    workers.push(worker);

    const taken = probes.takers.map((taker) => (taker.address() as Net.AddressInfo).port);
    expect(taken).not.toContain(Number(new URL(worker.settings.url).port));
    expect(worker.output()).toContain('The browser worker is ready');
  });

  it('stops with EADDRINUSE after three attempts', async () => {
    probes.toTake = 9;
    const error = await startLocalWorker().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('EADDRINUSE');
    expect(probes.takers).toHaveLength(9);
  });
});
