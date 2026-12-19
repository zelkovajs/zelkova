import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { CHAT_ADAPTER_CHECK_MS, CHAT_ADAPTER_RETRY_MS, startChatAdapters } from '../../src/chat/index.js';
import type { ChatAdapterDeps } from '../../src/chat/index.js';
import { ZelkovaError } from '../../src/contracts/index.js';
import type { HeldLock } from '../../src/store/index.js';
import { TestClock } from '../../src/testing/clock.js';
import { local } from './support/local-adapter.js';
import { PUBLIC_URL, newChatHarness } from './support/harness.js';

// The runner of the chat service adapters in the instance process (#832).

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The fake adapters that the runner made, with the options of each. */
const made: FakeAdapter[] = [];
/** The error of the next start, or null for a start that works. */
let startError: Error | null = null;

class FakeAdapter {
  stopped = false;
  #end!: (error?: unknown) => void;
  constructor(readonly options: Record<string, unknown>) {
    made.push(this);
  }
  run(): Promise<void> {
    if (startError !== null) return Promise.reject(startError);
    return new Promise((resolve, reject) => {
      this.#end = (error) => (error === undefined ? resolve() : reject(error));
    });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.#end?.();
  }
}

class CredentialRefusedError extends Error {
  override name = 'CredentialRefusedError';
}

function setup() {
  made.length = 0;
  startError = null;
  const clock = new TestClock(Date.parse('2026-12-01T00:00:00Z'));
  const held = new Set<string>();
  const values = new Map<string, string>([['chat.slack.bot', 'xoxb-1']]);
  const listeners: ((name: string) => void)[] = [];
  const lines: string[] = [];
  const deps = (): ChatAdapterDeps => ({
    entries: [{ registration: 'slack', package: '@zelkovajs/adapter-slack', secrets: { botToken: 'chat.slack.bot' } }],
    load: async () => FakeAdapter as never,
    async lock(name) {
      if (held.has(name)) return null;
      held.add(name);
      const lock: HeldLock = { release: async () => void held.delete(name), check: async () => held.has(name) };
      return lock;
    },
    secrets: {
      async use(name) {
        const value = values.get(name);
        if (value === undefined) throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`);
        return value;
      },
      onChange(listener) {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
    },
    credential: async () => ({ credential: 'zka_local', autoLinkByEmail: true }),
    fetch: async () => new Response(null, { status: 204 }),
    clock,
    out: (line) => lines.push(line),
  });
  const advance = async (ms: number) => {
    const limit = clock.ms + ms;
    await settle();
    while (clock.fireNext(limit)) await settle();
    clock.moveTo(limit);
  };
  const change = (name: string, value: string) => {
    values.set(name, value);
    for (const listener of [...listeners]) listener(name);
  };
  return { deps, held, values, lines, advance, change };
}

describe('the chat service adapters in the instance process', () => {
  it('starts the adapter with the secrets, a local credential and autoLinkByEmail', async () => {
    const t = setup();
    const adapters = startChatAdapters(t.deps());
    await vi.waitFor(() => expect(made).toHaveLength(1));
    expect(made[0]!.options).toMatchObject({ botToken: 'xoxb-1', credential: 'zka_local', autoLinkByEmail: true });
    expect(t.lines.join('\n')).not.toContain('xoxb-1');
    await adapters.close();
    expect(made[0]!.stopped).toBe(true);
    expect(t.held.size).toBe(0);
  });

  it('runs one adapter for two instances, and the second takes over after the first stops', async () => {
    const t = setup();
    const first = startChatAdapters(t.deps());
    await vi.waitFor(() => expect(made).toHaveLength(1));
    const second = startChatAdapters(t.deps());
    await t.advance(CHAT_ADAPTER_CHECK_MS * 3);
    expect(made).toHaveLength(1);
    await first.close();
    await t.advance(CHAT_ADAPTER_CHECK_MS);
    expect(made).toHaveLength(2);
    expect(made[1]!.stopped).toBe(false);
    await second.close();
  });

  it('does not stop the instance for a missing token, and tries again after the delay', async () => {
    const t = setup();
    t.values.clear();
    const adapters = startChatAdapters(t.deps());
    await t.advance(0);
    expect(made).toHaveLength(0);
    expect(t.lines.join('\n')).toContain('did not start');
    // The lock is free while the adapter does not run, so a different instance can try.
    expect(t.held.size).toBe(0);
    t.values.set('chat.slack.bot', 'xoxb-2');
    await t.advance(CHAT_ADAPTER_RETRY_MS);
    expect(made.map((adapter) => adapter.options['botToken'])).toEqual(['xoxb-2']);
    await adapters.close();
  });

  it('starts again after a failed start, but not after a refused token until a secret changes', async () => {
    const t = setup();
    startError = new Error('Slack is not available.');
    const adapters = startChatAdapters(t.deps());
    await t.advance(CHAT_ADAPTER_RETRY_MS);
    expect(made.length).toBe(2);
    startError = new CredentialRefusedError('Slack refused a token: invalid_auth.');
    await t.advance(CHAT_ADAPTER_RETRY_MS * 3);
    expect(made.length).toBe(3);
    expect(t.lines.join('\n')).toContain('after a change of its secrets');
    startError = null;
    t.change('chat.slack.bot', 'xoxb-3');
    await vi.waitFor(() => expect(made).toHaveLength(4));
    expect(made[3]!.options['botToken']).toBe('xoxb-3');
    await adapters.close();
  });

  it('goes on with the checks after a failure of the lock call', async () => {
    const t = setup();
    const deps = t.deps();
    const lock = deps.lock;
    let failures = 1;
    deps.lock = (name) => (failures-- > 0 ? Promise.reject(new Error('The database is not available.')) : lock(name));
    const adapters = startChatAdapters(deps);
    await t.advance(0);
    expect(made).toHaveLength(0);
    await t.advance(CHAT_ADAPTER_RETRY_MS);
    expect(made).toHaveLength(1);
    await adapters.close();
  });

  it('stops the adapter when the instance loses the lock', async () => {
    const t = setup();
    const adapters = startChatAdapters(t.deps());
    await vi.waitFor(() => expect(made).toHaveLength(1));
    t.held.clear();
    // The lock is free now, so the runner stops the adapter and then takes the lock again.
    await t.advance(CHAT_ADAPTER_CHECK_MS);
    expect(made[0]!.stopped).toBe(true);
    await t.advance(CHAT_ADAPTER_CHECK_MS);
    expect(made).toHaveLength(2);
    await adapters.close();
  });
});

describe('a chat service adapter in a started instance', () => {
  it('reads its token from the secret store, and calls the instance in process with a local credential', async () => {
    const adapterFile = fileURLToPath(new URL('./support/local-adapter.ts', import.meta.url));
    const h = await newChatHarness({ chat: { adapters: [{ registration: 'slack-main', package: adapterFile, secrets: { botToken: 'chat.slack.bot' } }] } });
    try {
      local.instances.length = 0;
      local.sent.length = 0;
      // The registration exists only after the start, so the first try failed. A new secret starts the adapter at once.
      await h.modules.store.secrets.put('chat.slack.bot', 'adapter', { value: 'xoxb-test' }, h.alice.accountId);
      await vi.waitFor(() => expect(local.instances).toHaveLength(1), { timeout: 10_000 });
      const adapter = local.instances[0]!;
      expect(adapter.options).toMatchObject({ botToken: 'xoxb-test', autoLinkByEmail: false });
      // A platform user without a link gets the link reply of the chat session manager.
      adapter.say({ thread: 'D1', platformUser: 'U9', text: 'hello' });
      await vi.waitFor(() => expect(local.sent).toHaveLength(1), { timeout: 10_000 });
      expect(local.sent[0]!.text).toContain(PUBLIC_URL);
      expect(h.lines.join('\n')).not.toContain('xoxb-test');
      expect(h.lines.some((line) => line.includes('started in this instance'))).toBe(true);
    } finally {
      await h.close();
    }
  }, 60_000);
});
