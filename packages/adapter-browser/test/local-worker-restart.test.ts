import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startLocalWorker } from './support/worker.js';

// Issue #784: a fake worker process. The test writes its output and ends it.
class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals): boolean {
    this.signalCode = signal;
    this.emit('exit', null, signal);
    this.emit('close', null, signal);
    return true;
  }
}

const spawned = vi.hoisted(() => [] as FakeProcess[]);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  const spawn = (() => {
    const fake = new FakeProcess();
    spawned.push(fake);
    return fake;
  }) as unknown as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});

afterEach(() => {
  spawned.splice(0);
});

/** Lets the stream events and the promise callbacks run. */
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 20));

describe('startLocalWorker after a restart', () => {
  it('waits for the ready line of the new worker process', async () => {
    const starting = startLocalWorker();
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    spawned[0]!.stdout.write('The browser worker is ready on 127.0.0.1:1.\n');
    const worker = await starting;

    await worker.stop();
    let started = false;
    const restart = worker.start().then(() => (started = true));
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    spawned[1]!.stdout.write('The browser worker starts run-server.\n');
    await settle();
    expect(started).toBe(false);

    spawned[1]!.stdout.write('The browser worker is ready on 127.0.0.1:1.\n');
    await restart;
    expect(started).toBe(true);
    await worker.close();
  });
});
