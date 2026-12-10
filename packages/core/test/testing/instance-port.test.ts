import type * as Net from 'node:net';
import type { Server } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { StartupError, ZelkovaModule } from '../../src/index.js';
import { startTestInstance } from '../../src/testing/index.js';
import type { TestInstance } from '../../src/testing/index.js';

// Issue #642: a different process takes the free port of the test instance after the
// probe closes and before the instance listens. The mock does that for the next probes.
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

@ZelkovaModule({})
class EmptyModule {}

const instances: TestInstance[] = [];

afterEach(async () => {
  probes.toTake = 0;
  for (const instance of instances.splice(0)) await instance.close();
  for (const taker of probes.takers.splice(0)) await new Promise((resolve) => taker.close(resolve));
});

describe('startTestInstance and a free port that a different process takes', () => {
  it('starts on a new free port', async () => {
    probes.toTake = 1;
    const instance = await startTestInstance(EmptyModule, { consoleRoot: null });
    instances.push(instance);

    const taken = (probes.takers[0]!.address() as Net.AddressInfo).port;
    expect(instance.url).not.toBe(`http://localhost:${taken}`);
    expect(instance.app.config.values.server.publicUrl).toBe(instance.url);
    expect((await fetch(`${instance.url}/readyz`)).status).toBe(200);
  });

  it('stops with EADDRINUSE after three ports in use', async () => {
    probes.toTake = 3;
    const error = await startTestInstance(EmptyModule, { consoleRoot: null }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).message).toContain('EADDRINUSE');
    expect(probes.takers).toHaveLength(3);
  });
});
