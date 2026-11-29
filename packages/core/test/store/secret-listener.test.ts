import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AccountId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import { openCredentialSwap, openSystemStore } from '../../src/store/index.js';
import type { CredentialSwap, ListenHandlers, Listener, OpenSystemStore, StoreConnection } from '../../src/store/index.js';
import { createSecretStore } from '../../src/store/secrets.js';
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

  it('makes each credential swap read its secret again, and a later call uses the new key', async () => {
    await writer.secrets.put('model.vendor', 'model', 'key-1', admin);
    await writer.secrets.put('model.other', 'model', 'other-1', admin);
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
    await writer.secrets.put('model.vendor', 'model', 'key-2', admin);
    await settle();
    expect(seen).toEqual([]);
    expect(vendor.current()?.credential).toBe('key-1');

    reconnect();
    await waitUntil(() => made.vendor.length === 2);

    expect(droppable.listens()).toBe(2);
    expect([...seen].sort()).toEqual(['model.other', 'model.vendor']);
    const lease = vendor.acquire()!;
    expect(lease.instance.credential).toBe('key-2');
    lease.release();
    await waitUntil(() => made.vendor[0]!.closed);
    // The value of model.other did not change, so its swap opens no fresh instance.
    await vendor.replace();
    await other.replace();
    expect(made.other).toHaveLength(1);
    expect((await store.health()).checks['secretNotifications']).toBe('ok');

    await vendor.close();
    await other.close();
  });

  it('returns the new value from the secret cache after the listener connects again', async () => {
    await writer.secrets.put('model.vendor', 'model', 'old', admin);
    expect(await store.secrets.use('model.vendor')).toBe('old');

    const reconnect = await droppable.lose();
    // A change that sends no notification stands for a notification that the store missed.
    const blob = await store.crypto.encrypt('new', { table: 'secrets', column: 'value_enc', rowId: 'model.vendor' });
    await sql`update secrets set value_enc = ${blob} where name = 'model.vendor'`.execute(store.db);
    const seen: string[] = [];
    store.onSecretChange((name) => seen.push(name));

    reconnect();
    await waitUntil(() => seen.length > 0);

    expect(await store.secrets.use('model.vendor')).toBe('new');
    expect(harness.lines.join('\n')).toContain('The secret listener lost its connection.');
  });
});

describe('SecretStoreInternals.forgetAll', () => {
  it('stops a read that started before the call from a fill of the cache', async () => {
    const harness = await newHarness();
    const store = await openMigrated(harness);
    try {
      await store.secrets.put('model.vendor', 'model', 'old', admin);
      let release!: () => void;
      let gate: Promise<void> = new Promise<void>((resolve) => {
        release = resolve;
      });
      const secrets = createSecretStore({
        db: store.db,
        crypto: {
          encrypt: (value, ctx) => store.crypto.encrypt(value, ctx),
          async decrypt<T>(blob: Buffer, ctx: Parameters<OpenSystemStore['crypto']['decrypt']>[1]): Promise<T> {
            await gate;
            return store.crypto.decrypt<T>(blob, ctx);
          },
        },
        clock: manualClock(),
        cacheTtlMs: 60_000,
        contributions: [],
        logger: () => null,
      });
      secrets.setCacheEnabled(true);

      // The read has the old row. Then the cache forgets each value, and the row changes.
      const early = secrets.use('model.vendor');
      await settle();
      secrets.forgetAll();
      release();
      expect(await early).toBe('old');
      gate = Promise.resolve();
      const blob = await store.crypto.encrypt('new', { table: 'secrets', column: 'value_enc', rowId: 'model.vendor' });
      await sql`update secrets set value_enc = ${blob} where name = 'model.vendor'`.execute(store.db);

      expect(await secrets.use('model.vendor')).toBe('new');
    } finally {
      await store.close();
      await harness.pg.close();
    }
  });
});
