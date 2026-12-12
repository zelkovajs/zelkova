import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AccountId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import { openCredentialSwap, openSystemStore } from '../../src/store/index.js';
import type { CredentialSwap, ListenHandlers, Listener, OpenSystemStore, StoreConnection } from '../../src/store/index.js';
import { fakeLogger, newHarness, openMigrated } from './support/harness.js';
import type { Harness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;

/**
 * A connection whose listener a test can stop. `lose` ends the listener and calls its
 * `onLost`. The next `listen` waits until the test calls the function that `lose` returns.
 */
function droppableConnection(base: StoreConnection) {
  let handlers: ListenHandlers | undefined;
  let inner: Listener | undefined;
  let gate: Promise<void> = Promise.resolve();
  let listens = 0;
  const connection: StoreConnection = {
    createDialect: () => base.createDialect(),
    async listen(channel, next) {
      await gate;
      listens += 1;
      inner = await base.listen(channel, next);
      handlers = next;
      return inner;
    },
  };
  return {
    connection,
    listens: () => listens,
    async lose(): Promise<() => void> {
      let open!: () => void;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      await inner?.close();
      handlers?.onLost(new Error('The listener connection closed.'));
      return open;
    },
  };
}

/** Waits in real time until the check is true. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** PGlite sends a notification after the commit, on a later turn of the event loop. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

class Instance {
  credential: string | null = null;
  closed = false;

  async open(credential: string | null): Promise<void> {
    this.credential = credential;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('the secret listener after a loss', () => {
  let harness: Harness;
  let writer: OpenSystemStore;
  let droppable: ReturnType<typeof droppableConnection>;
  let store: OpenSystemStore;

  beforeEach(async () => {
    harness = await newHarness();
    writer = await openMigrated(harness);
    droppable = droppableConnection(harness.options.connection);
    store = await openSystemStore({ ...harness.options, connection: droppable.connection });
    store.attachLogger(fakeLogger);
  });

  afterEach(async () => {
    await store.close();
    await writer.close();
    await harness.pg.close();
  });

  it('reads every reference after the listener connects again, and tells onChange only the changed names', async () => {
    harness.secretStore.set('vault/vendor', 'key-1');
    harness.secretStore.set('vault/vendor-2', 'key-2');
    harness.secretStore.set('vault/other', 'other-1');
    await writer.secrets.put('model.vendor', 'model', { ref: 'vault/vendor' }, admin);
    await writer.secrets.put('model.other', 'model', { ref: 'vault/other' }, admin);
    await settle();
    const made = { vendor: [] as Instance[], other: [] as Instance[] };
    const open = (name: 'vendor' | 'other'): Promise<CredentialSwap<Instance>> =>
      openCredentialSwap<Instance>({
        secret: `model.${name}`,
        secrets: store.secrets,
        create: () => {
          const instance = new Instance();
          made[name].push(instance);
          return instance;
        },
        drainTimeoutMs: 30_000,
        clock: manualClock(),
      });
    const vendor = await open('vendor');
    const other = await open('other');
    const seen: string[] = [];
    store.onSecretChange((name) => {
      seen.push(name);
      if (name === 'model.vendor') void vendor.replace();
      if (name === 'model.other') void other.replace();
    });

    const reconnect = await droppable.lose();
    expect((await store.health()).checks['secretNotifications']).toBe('not listening');
    // The store does not receive this notification.
    await writer.secrets.put('model.vendor', 'model', { ref: 'vault/vendor-2' }, admin);
    await settle();
    expect(seen).toEqual([]);
    expect(vendor.current()?.credential).toBe('key-1');

    reconnect();
    await waitUntil(() => made.vendor.length === 2);

    expect(droppable.listens()).toBe(2);
    // The value of model.other did not change, so onChange does not get it.
    expect(seen).toEqual(['model.vendor']);
    const lease = vendor.acquire()!;
    expect(lease.instance.credential).toBe('key-2');
    lease.release();
    await waitUntil(() => made.vendor[0]!.closed);
    expect(made.other).toHaveLength(1);
    expect((await store.health()).checks['secretNotifications']).toBe('ok');
    expect(harness.lines.join('\n')).toContain('The secret listener lost its connection.');

    await vendor.close();
    await other.close();
  });
});
