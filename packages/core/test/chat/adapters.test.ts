import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { ConversationalAdapter } from '@zelkovajs/adapter-kit';
import type { KitOptions, OutboxItem } from '@zelkovajs/adapter-kit';

import { CHAT_ADAPTER_CHECK_MS, CHAT_ADAPTER_RETRY_MS, chatContributionFor, startChatAdapters } from '../../src/chat/index.js';
import { safeErrorText } from '../../src/chat/adapters.js';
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
  /** Ends the run with an error, as a failure of the chat service after the start. */
  fail(error: Error): void {
    this.#end(error);
  }
}

class CredentialRefusedError extends Error {
  override name = 'CredentialRefusedError';
}

function setup() {
  made.length = 0;
  startError = null;
  const clock = new TestClock(Date.parse('2026-12-01T00:00:00Z'));
  /** The held locks, with a token for each holder. A lost lock that a different runner takes again stays lost for its old holder. */
  const held = new Map<string, symbol>();
  const values = new Map<string, string>([['chat.slack.bot', 'xoxb-1']]);
  const listeners: ((name: string) => void)[] = [];
  const lines: string[] = [];
  const deps = (instance = 'instance-1'): ChatAdapterDeps => ({
    entries: [{ registration: 'slack', package: '@zelkovajs/adapter-slack', secrets: { botToken: 'chat.slack.bot' } }],
    load: async () => FakeAdapter as never,
    async lock(name) {
      if (held.has(name)) return null;
      const token = Symbol(name);
      held.set(name, token);
      const lock: HeldLock = {
        release: async () => {
          if (held.get(name) === token) held.delete(name);
        },
        check: async () => held.get(name) === token,
      };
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
    instance,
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

/**
 * A fake outbox for the kit: `GET` gives each item after the cursor that has no ack, and an
 * empty page after a short wait. `POST .../ack` acknowledges the items up to its `upTo`.
 */
function fakeOutbox(items: OutboxItem[]) {
  const state = { acked: 0 };
  const fetch: ChatAdapterDeps['fetch'] = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/v1/adapter/outbox/ack') {
      state.acked = Math.max(state.acked, Number((JSON.parse(init.body as string) as { upTo: string }).upTo));
      return new Response(null, { status: 204 });
    }
    const after = Math.max(state.acked, Number(searchParams.get('after') ?? 0));
    const page = items.filter((item) => Number(item.id) > after);
    if (page.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    return Response.json({ items: page, cursor: page.at(-1)?.id ?? null });
  };
  return { state, fetch };
}

describe('the state of an adapter in the instance process (#845)', () => {
  const entry = { registration: 'slack', package: '@zelkovajs/adapter-slack' };

  it('gives running on this instance, running on a different instance, and off after the close', async () => {
    const t = setup();
    const first = startChatAdapters(t.deps('instance-1'));
    expect(first.states()).toEqual([{ ...entry, state: 'off', instance: null, error: null }]);
    await vi.waitFor(() => expect(first.states()[0]!.state).toBe('running'));
    expect(first.states()).toEqual([{ ...entry, state: 'running', instance: 'instance-1', error: null }]);
    const second = startChatAdapters(t.deps('instance-2'));
    await t.advance(0);
    expect(second.states()).toEqual([{ ...entry, state: 'running', instance: null, error: null }]);
    await first.close();
    expect(first.states()[0]!.state).toBe('off');
    await t.advance(CHAT_ADAPTER_CHECK_MS);
    expect(second.states()[0]).toMatchObject({ state: 'running', instance: 'instance-2' });
    await second.close();
  });

  it('gives failed with the last error, and refused after a refused token, without a token in the error', async () => {
    const t = setup();
    t.values.clear();
    const adapters = startChatAdapters(t.deps());
    await t.advance(0);
    expect(adapters.states()[0]).toMatchObject({ state: 'failed', instance: null, error: 'The secret "chat.slack.bot" does not exist.' });
    t.values.set('chat.slack.bot', 'xoxb-secret-1');
    startError = new CredentialRefusedError('Slack refused xoxb-secret-1 for zka_local: invalid_auth.');
    await t.advance(CHAT_ADAPTER_RETRY_MS);
    expect(adapters.states()[0]).toMatchObject({ state: 'refused', instance: null, error: 'Slack refused [hidden] for [hidden]: invalid_auth.' });
    // A new token starts the adapter again.
    startError = null;
    t.change('chat.slack.bot', 'xoxb-secret-2');
    await vi.waitFor(() => expect(adapters.states()[0]).toMatchObject({ state: 'running', error: null }));
    await adapters.close();
  });

  it('removes the known values, each URL query and each word that looks like a token from an error', () => {
    const text = safeErrorText(
      new Error('POST https://slack.com/api/chat.postMessage?token=abc failed for my-token. See wss://wss.slack.com/link/#ticket. Key T1234567890abcdefghijk.'),
      ['my-token'],
    );
    expect(text).toBe('POST https://slack.com/api/chat.postMessage[hidden] failed for [hidden]. See wss://wss.slack.com/link/[hidden] Key [hidden]');
    expect(safeErrorText('The adapter /home/user/node_modules/@zelkovajs/adapter-slack failed.', [])).toBe(
      'The adapter /home/user/node_modules/@zelkovajs/adapter-slack failed.',
    );
    expect(safeErrorText(new Error('x'.repeat(600)), []).length).toBe(501);
  });
});

describe('the log lines of an adapter in the instance process (#854)', () => {
  it('writes no secret value and no credential for a start error and a run error', async () => {
    const t = setup();
    t.values.set('chat.slack.bot', 'xoxb-secret-1');
    startError = new Error('The start failed for xoxb-secret-1 and zka_local.');
    const adapters = startChatAdapters(t.deps());
    await t.advance(0);
    expect(t.lines.join('\n')).toContain('The start failed for [hidden] and [hidden].');
    startError = null;
    await t.advance(CHAT_ADAPTER_RETRY_MS);
    expect(made).toHaveLength(2);
    made[1]!.fail(new Error('The run failed for xoxb-secret-1 and zka_local.'));
    await t.advance(0);
    const log = t.lines.join('\n');
    expect(log).toContain('The run failed for [hidden] and [hidden].');
    expect(log).not.toContain('xoxb-secret-1');
    expect(log).not.toContain('zka_local');
    await adapters.close();
  });
});

describe('the outbox fence of an adapter in the instance process (#848)', () => {
  it('stops the posts of the old holder after a lost lock connection, and the new holder posts each item once', async () => {
    const t = setup();
    const item = (id: string): OutboxItem => ({ id, thread: `T${id}`, runId: `run_${id}` as never, kind: 'result', text: `Result ${id}.` });
    const outbox = fakeOutbox([item('1'), item('2'), item('3')]);
    const sent: { by: number; thread: string }[] = [];
    const kits: Kit[] = [];
    /** Runs at each post. */
    let onSend: () => void = () => {};
    class Kit extends ConversationalAdapter {
      readonly n = kits.push(this) - 1;
      constructor(options: KitOptions) {
        super({ ...options, outboxWait: '1s' });
      }
      async start(): Promise<void> {}
      async send(thread: string): Promise<void> {
        sent.push({ by: this.n, thread });
        onSend();
      }
    }
    // PostgreSQL frees the lock of the first instance during its post of the first item.
    onSend = () => {
      onSend = () => {};
      t.held.clear();
    };
    const deps = { ...t.deps(), load: async () => Kit as never, fetch: outbox.fetch };
    const first = startChatAdapters(deps);
    await vi.waitFor(() => expect(outbox.state.acked).toBe(1));
    // The second instance takes the free lock before the first instance finds the loss.
    const second = startChatAdapters(deps);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    await vi.waitFor(() => expect(outbox.state.acked).toBe(3));
    expect(sent).toEqual([
      { by: 0, thread: 'T1' },
      { by: 1, thread: 'T2' },
      { by: 1, thread: 'T3' },
    ]);
    // The first instance finds the loss at its next check, and stops its adapter.
    await t.advance(CHAT_ADAPTER_CHECK_MS);
    expect(t.lines.join('\n')).toContain('lost the lock');
    await Promise.all([first.close(), second.close()]);
    expect(sent).toHaveLength(3);
  });
});

describe('a chat service adapter in a started instance', () => {
  it('reads its token from the secret store, and calls the instance in process with a local credential', async () => {
    const adapterFile = fileURLToPath(new URL('./support/local-adapter.ts', import.meta.url));
    const h = await newChatHarness({ chat: { adapters: [{ registration: 'slack-main', package: adapterFile, secrets: { botToken: 'chat.slack.bot' } }] } });
    try {
      local.instances.length = 0;
      local.sent.length = 0;
      const states = async () => {
        const response = await h.modules.server.fastify.inject({ url: '/v1/admin/adapters', headers: { cookie: h.aliceCookie, origin: PUBLIC_URL } });
        expect(response.body).not.toContain('xoxb-test');
        return response.json<{ inProcess: { state: string; instance: string | null }[] }>().inProcess;
      };
      // The registration exists only after the start, so the first try failed. A new secret starts the adapter at once.
      await vi.waitFor(async () => expect((await states())[0]?.state).toBe('failed'), { timeout: 10_000 });
      await h.modules.store.secrets.put('chat.slack.bot', 'adapter', { value: 'xoxb-test' }, h.alice.accountId);
      await vi.waitFor(() => expect(local.instances).toHaveLength(1), { timeout: 10_000 });
      // The page Chat services reads the state of the adapter in the list of the registrations (#845).
      expect(await states()).toEqual([
        { registration: 'slack-main', package: adapterFile, state: 'running', instance: expect.any(String), error: null },
      ]);
      const adapter = local.instances[0]!;
      expect(adapter.options).toMatchObject({ botToken: 'xoxb-test', autoLinkByEmail: false });
      // A platform user without a link gets the link reply of the chat session manager.
      adapter.say({ thread: 'D1', platformUser: 'U9', text: 'hello' });
      await vi.waitFor(() => expect(local.sent).toHaveLength(1), { timeout: 10_000 });
      expect(local.sent[0]!.text).toContain(PUBLIC_URL);
      expect(h.lines.join('\n')).not.toContain('xoxb-test');
      expect(h.lines.some((line) => line.includes('started in this instance'))).toBe(true);
      // The store refuses to delete the secret of the entry, and the list names the adapter (#846).
      await expect(h.modules.store.secrets.delete('chat.slack.bot', h.alice.accountId)).rejects.toMatchObject({
        code: 'conflict',
        details: { usedBy: ['chat:adapter.slack-main'] },
      });
      const listed = await h.modules.store.secrets.list();
      expect(listed.find((secret) => secret.name === 'chat.slack.bot')?.usedBy).toEqual(['chat:adapter.slack-main']);
    } finally {
      await h.close();
    }
  }, 60_000);
});

describe('the secret references of chat.adapters (#846)', () => {
  it('names each secret of each entry once, with the registration as the user', () => {
    const references = chatContributionFor([
      { registration: 'slack-main', secrets: { botToken: 'chat.slack.bot', appToken: 'chat.slack.app', other: 'chat.slack.bot' } },
      { registration: 'slack-two', secrets: { botToken: 'chat.slack.bot' } },
      { registration: 'no-secrets' },
    ]).secretReferences?.();
    expect(references).toEqual({
      'chat.slack.bot': ['chat:adapter.slack-main', 'chat:adapter.slack-two'],
      'chat.slack.app': ['chat:adapter.slack-main'],
    });
    expect(chatContributionFor([]).secretReferences?.()).toEqual({});
  });
});
