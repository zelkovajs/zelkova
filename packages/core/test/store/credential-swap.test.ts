import { describe, expect, it, vi } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import { openCredentialSwap } from '../../src/store/index.js';
import type { CredentialFailureStage, CredentialSwapOptions } from '../../src/store/index.js';

/** An instance that records its credential and its close. */
class Instance {
  credential: string | null | undefined;
  closed = false;

  constructor(private readonly failOpen: boolean) {}

  async open(credential: string | null): Promise<void> {
    if (this.failOpen) throw new Error('The vendor refused the key.');
    this.credential = credential;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface Setup {
  value?: string | undefined;
  failOpen?: boolean;
}

function setup(start: Setup = {}) {
  const clock = manualClock();
  const state = { value: 'value' in start ? start.value : 'key-1', failOpen: start.failOpen ?? false };
  const made: Instance[] = [];
  const failures: Array<[CredentialFailureStage, boolean]> = [];
  const options: CredentialSwapOptions<Instance> = {
    secret: 'model.vendor',
    secrets: {
      async use(name) {
        if (state.value === undefined) throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`);
        return state.value;
      },
    },
    create: () => {
      const instance = new Instance(state.failOpen);
      made.push(instance);
      return instance;
    },
    drainTimeoutMs: 30_000,
    clock,
    onFailure: (stage, _error, replacing) => failures.push([stage, replacing]),
  };
  return { clock, state, made, failures, options };
}

/** Lets each pending close run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('openCredentialSwap', () => {
  it('opens the first instance with the value of the secret', async () => {
    const { made, options } = setup();
    const swap = await openCredentialSwap(options);
    expect(swap.available).toBe(true);
    expect(swap.current()).toBe(made[0]);
    expect(made[0]!.credential).toBe('key-1');
  });

  it('opens an instance with null when the options name no secret', async () => {
    const { made, options } = setup();
    const swap = await openCredentialSwap({ ...options, secret: undefined });
    expect(swap.available).toBe(true);
    expect(made[0]!.credential).toBeNull();
  });

  it('lets a running call finish on the old instance, gives later calls the new one, and closes the old one after the call', async () => {
    const { state, made, options } = setup();
    const swap = await openCredentialSwap(options);
    const running = swap.acquire()!;

    state.value = 'key-2';
    await swap.replace();

    expect(made).toHaveLength(2);
    expect(running.instance.credential).toBe('key-1');
    expect(swap.acquire()!.instance.credential).toBe('key-2');
    expect(made[0]!.closed).toBe(false);

    running.release();
    running.release();
    await settle();
    expect(made[0]!.closed).toBe(true);
    expect(made[1]!.closed).toBe(false);
  });

  it('closes an old instance at once when it has no running call', async () => {
    const { state, made, options } = setup();
    const swap = await openCredentialSwap(options);
    state.value = 'key-2';
    await swap.replace();
    await settle();
    expect(made[0]!.closed).toBe(true);
  });

  it('closes an old instance after the drain timeout, also with a running call', async () => {
    const { clock, state, made, options } = setup();
    const swap = await openCredentialSwap(options);
    const running = swap.acquire()!;
    state.value = 'key-2';
    await swap.replace();

    clock.advance(29_999);
    await settle();
    expect(made[0]!.closed).toBe(false);
    clock.advance(1);
    await settle();
    expect(made[0]!.closed).toBe(true);
    // A release after the timeout changes nothing.
    running.release();
  });

  it('opens no instance when the value did not change', async () => {
    const { made, options } = setup();
    const swap = await openCredentialSwap(options);
    await swap.replace();
    expect(made).toHaveLength(1);
  });

  it('keeps the old instance when the new instance does not open', async () => {
    const { state, made, failures, options } = setup();
    const swap = await openCredentialSwap(options);
    state.value = 'key-2';
    state.failOpen = true;
    await swap.replace();
    expect(swap.current()).toBe(made[0]);
    expect(made[0]!.closed).toBe(false);
    expect(failures).toEqual([['open', true]]);
  });

  it('keeps the old instance when the secret does not read', async () => {
    const { state, made, failures, options } = setup();
    const swap = await openCredentialSwap(options);
    state.value = undefined;
    await swap.replace();
    expect(swap.current()).toBe(made[0]);
    expect(failures).toEqual([['secret', true]]);
  });

  it('has no instance after a failed first open, and opens one at the next replace', async () => {
    const { state, failures, options } = setup({ value: undefined });
    const swap = await openCredentialSwap(options);
    expect(swap.available).toBe(false);
    expect(swap.acquire()).toBeUndefined();
    expect(failures).toEqual([['secret', false]]);

    state.value = 'key-1';
    await swap.replace();
    expect(swap.available).toBe(true);
    expect(swap.current()!.credential).toBe('key-1');
  });

  it('reads the latest value after two changes close together', async () => {
    const { state, made, options } = setup();
    const swap = await openCredentialSwap(options);
    state.value = 'key-2';
    const first = swap.replace();
    state.value = 'key-3';
    const second = swap.replace();
    await Promise.all([first, second]);
    expect(swap.current()!.credential).toBe('key-3');
    expect(made.length).toBeLessThanOrEqual(3);
  });

  it('closes the current instance and each old instance at close, and opens nothing after', async () => {
    const { state, made, options } = setup();
    const swap = await openCredentialSwap(options);
    const running = swap.acquire()!;
    state.value = 'key-2';
    await swap.replace();

    await swap.close();
    expect(made.map((instance) => instance.closed)).toEqual([true, true]);
    expect(swap.available).toBe(false);
    expect(swap.acquire()).toBeUndefined();

    state.value = 'key-3';
    await swap.replace();
    expect(made).toHaveLength(2);
    running.release();
  });

  it('returns after firstOpenWaitMs with no instance, then reads a change that arrives before the first open ends', async () => {
    const { clock, state, made, failures, options } = setup();
    let end!: () => void;
    const answer = new Promise<void>((resolve) => {
      end = resolve;
    });
    const swap = await (async () => {
      const pending = openCredentialSwap({
        ...options,
        firstOpenWaitMs: 5_000,
        create: () => {
          const instance = options.create();
          const open = instance.open.bind(instance);
          // Only the first instance waits for an answer.
          instance.open = made.length === 1 ? async (credential) => answer.then(() => open(credential)) : open;
          return instance;
        },
      });
      await settle();
      clock.advance(5_000);
      return pending;
    })();
    expect(swap.available).toBe(false);

    state.value = 'key-2';
    const replaced = swap.replace();
    end();
    await replaced;
    expect(made.map((instance) => instance.credential)).toEqual(['key-1', 'key-2']);
    expect(swap.current()).toBe(made[1]);
    await settle();
    expect(made[0]!.closed).toBe(true);
    expect(failures).toEqual([]);
  });

  it('closes without a wait for a first open that runs, and closes its instance when that open ends', async () => {
    const { clock, made, options } = setup();
    let end!: () => void;
    const answer = new Promise<void>((resolve) => {
      end = resolve;
    });
    const pending = openCredentialSwap({
      ...options,
      firstOpenWaitMs: 5_000,
      create: () => {
        const instance = options.create();
        const open = instance.open.bind(instance);
        instance.open = async (credential) => answer.then(() => open(credential));
        return instance;
      },
    });
    await settle();
    clock.advance(5_000);
    const swap = await pending;

    await swap.close();
    expect(made[0]!.closed).toBe(false);
    end();
    await vi.waitFor(() => expect(made[0]!.closed).toBe(true));
    expect(swap.available).toBe(false);
  });

  it('reports a failed close of an old instance', async () => {
    const { state, made, failures, options } = setup();
    const swap = await openCredentialSwap(options);
    made[0]!.close = async () => {
      throw new Error('The vendor connection is gone.');
    };
    state.value = 'key-2';
    await swap.replace();
    await settle();
    expect(failures).toEqual([['close', true]]);
  });
});

describe('openCredentialSwap with openRetryDelayMs (#705)', () => {
  /** Waits 1 second, then 2 seconds, then 4 seconds, and so on. */
  const delays: number[] = [];
  const openRetryDelayMs = (failures: number): number => {
    delays.push(failures);
    return 1_000 * 2 ** (failures - 1);
  };

  it('tries a failed open again with a longer wait each time, until an open succeeds', async () => {
    delays.length = 0;
    const { clock, state, made, failures, options } = setup({ failOpen: true });
    const swap = await openCredentialSwap({ ...options, openRetryDelayMs });
    expect(made).toHaveLength(1);

    clock.advance(999);
    await settle();
    expect(made).toHaveLength(1);
    clock.advance(1);
    await settle();
    expect(made).toHaveLength(2);

    // The second retry comes 2 seconds after the first retry failed.
    clock.advance(1_999);
    await settle();
    expect(made).toHaveLength(2);
    state.failOpen = false;
    clock.advance(1);
    await settle();
    expect(made).toHaveLength(3);
    expect(swap.current()).toBe(made[2]);
    expect(delays).toEqual([1, 2]);
    expect(failures).toEqual([['open', false], ['open', true]]);

    // After the open succeeds, nothing tries again.
    clock.advance(60_000);
    await settle();
    expect(made).toHaveLength(3);
  });

  it('tries a failed open of a new value again and keeps the old instance meanwhile', async () => {
    delays.length = 0;
    const { clock, state, made, options } = setup();
    const swap = await openCredentialSwap({ ...options, openRetryDelayMs });
    state.value = 'key-2';
    state.failOpen = true;
    await swap.replace();
    expect(swap.current()).toBe(made[0]);

    state.failOpen = false;
    clock.advance(1_000);
    await settle();
    expect(swap.current()!.credential).toBe('key-2');
    expect(made[0]!.closed).toBe(true);
  });

  it('starts a new count at a replace, and the replace cancels the wait of the old retry', async () => {
    delays.length = 0;
    const { clock, made, options } = setup({ failOpen: true });
    const swap = await openCredentialSwap({ ...options, openRetryDelayMs });
    clock.advance(1_000);
    await settle();
    expect(delays).toEqual([1, 2]);

    await swap.replace();
    expect(made).toHaveLength(3);
    expect(delays).toEqual([1, 2, 1]);
    // The retry of 2 seconds from before the replace does not run. The new one runs after 1 second.
    clock.advance(1_000);
    await settle();
    expect(made).toHaveLength(4);
  });

  it('stops the retries at close', async () => {
    const { clock, made, options } = setup({ failOpen: true });
    const swap = await openCredentialSwap({ ...options, openRetryDelayMs });
    await swap.close();
    clock.advance(60_000);
    await settle();
    expect(made).toHaveLength(1);
  });

  it('gives a failed read of the secret no retry', async () => {
    const { clock, failures, options } = setup({ value: undefined });
    await openCredentialSwap({ ...options, openRetryDelayMs });
    clock.advance(60_000);
    await settle();
    expect(failures).toEqual([['secret', false]]);
  });

  it('gives a failed open no retry without openRetryDelayMs', async () => {
    const { clock, made, options } = setup({ failOpen: true });
    await openCredentialSwap(options);
    clock.advance(60_000);
    await settle();
    expect(made).toHaveLength(1);
  });
});
