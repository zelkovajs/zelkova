import type { FastifyInstance } from 'fastify';

import { writeLine } from '../contracts/index.js';
import type { Clock, OutputLine, Timer } from '../contracts/index.js';
import type { HeldLock, SecretStore } from '../store/index.js';

import type { ChatAdapterEntry } from './settings.js';

// The chat service adapters in the instance process (#832). One instance at a time runs each
// adapter: the holder of the advisory lock `zelkova.chat.adapter.<registration>`. The outbox has
// no lease on an item, so two adapters of one registration would post each item twice.
//
// PostgreSQL frees the lock at once when its connection breaks, but the runner finds the loss
// only at its next check. So a fence checks the lock after each outbox call of the adapter
// (#848). After a lost lock, the call fails: the kit posts no item from it and no item after
// its current item. The new holder posts those items.

/** The time between two checks of the lock, and between two tries of a free lock. */
export const CHAT_ADAPTER_CHECK_MS = 10_000;
/** The wait after a failure, such as a missing token or a chat service that is not available. */
export const CHAT_ADAPTER_RETRY_MS = 60_000;
/** The base URL of the calls of an adapter in the instance. `injectFetch` does not use the host. */
const LOCAL_URL = 'http://zelkova.local';

/** The part of a `ConversationalAdapter` that the runner uses. */
interface Adapter {
  /** Resolves after `stop`. Rejects when the start fails, or when Zelkova refuses the credential. */
  run(): Promise<void>;
  stop(): Promise<void>;
}

type AdapterClass = new (options: Record<string, unknown>) => Adapter;

export interface ChatAdapterDeps {
  entries: readonly ChatAdapterEntry[];
  /** Loads the adapter class of a package. */
  load(pkg: string): Promise<AdapterClass>;
  /** Takes an advisory lock, or gives null if a different session holds it. */
  lock(name: string): Promise<HeldLock | null>;
  secrets: Pick<SecretStore, 'use' | 'onChange'>;
  /** A new credential of the registration in memory, and the `autoLinkByEmail` of the registration. */
  credential(registration: string): Promise<{ credential: string; autoLinkByEmail: boolean }>;
  /** The transport of the calls to Zelkova. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  clock: Clock;
  out: OutputLine;
}

export interface LocalChatAdapters {
  /** Stops each adapter, and releases each lock. */
  close(): Promise<void>;
}

/** Starts one runner for each entry of `chat.adapters`. The first try starts at once, and the call does not wait for it. */
export function startChatAdapters(deps: ChatAdapterDeps): LocalChatAdapters {
  const runners = deps.entries.map((entry) => startRunner(deps, entry));
  return {
    async close() {
      await Promise.all(runners.map((runner) => runner.close()));
    },
  };
}

function startRunner(deps: ChatAdapterDeps, entry: ChatAdapterEntry): LocalChatAdapters {
  const secrets = entry.secrets ?? {};
  const secretNames = new Set(Object.values(secrets));
  const lockName = `zelkova.chat.adapter.${entry.registration}`;
  let lock: HeldLock | null = null;
  let adapter: Adapter | null = null;
  /** True after the chat service refused a token. Only a change of a secret of the entry starts the adapter again. */
  let refused = false;
  let closed = false;
  let timer: Timer | null = null;
  /** The steps run one at a time, in this chain. */
  let current: Promise<void> = Promise.resolve();

  const log = (level: 'info' | 'warn' | 'error', message: string, error?: unknown): void => {
    const fields: Record<string, unknown> = { registration: entry.registration, package: entry.package };
    if (error !== undefined) fields['error'] = error instanceof Error ? error.message : String(error);
    writeLine(deps.out, 'chat', level, message, fields);
  };

  const step = (action: () => Promise<void>): void => {
    current = current.then(action).catch((error: unknown) => log('error', 'A step of the chat service adapter failed.', error));
  };

  const schedule = (ms: number): void => {
    timer?.cancel();
    timer = closed ? null : deps.clock.setTimeout(() => step(check), ms);
  };

  /** Stops the adapter, and then releases the lock, so a different instance can take it. */
  const stopAdapter = async (): Promise<void> => {
    const running = adapter;
    adapter = null;
    try {
      await running?.stop();
    } catch (error) {
      log('error', 'The chat service adapter failed to stop.', error);
    }
    const held = lock;
    lock = null;
    await held?.release().catch(() => {});
  };

  /** The run of the adapter ended without a stop of the runner: the start failed, or Zelkova refused the credential. */
  const ended = (instance: Adapter, error: unknown): void => {
    if (adapter !== instance) return;
    refused = error instanceof Error && error.name === 'CredentialRefusedError';
    if (refused) log('error', 'The chat service refused a token of the adapter. The adapter starts again after a change of its secrets.', error);
    else log('error', `The chat service adapter stopped. It starts again in ${CHAT_ADAPTER_RETRY_MS / 1_000} seconds.`, error);
    timer?.cancel();
    step(async () => {
      if (adapter !== instance) return;
      await stopAdapter();
      if (!refused) schedule(CHAT_ADAPTER_RETRY_MS);
    });
  };

  const start = async (held: HeldLock): Promise<void> => {
    const Adapter = await deps.load(entry.package);
    const options: Record<string, unknown> = {};
    for (const [option, secret] of Object.entries(secrets)) options[option] = await deps.secrets.use(secret);
    const { credential, autoLinkByEmail } = await deps.credential(entry.registration);
    const instance = new Adapter({ ...options, autoLinkByEmail, url: LOCAL_URL, credential, fetch: fenceOutbox(deps.fetch, held) });
    adapter = instance;
    instance.run().then(
      () => ended(instance, new Error('The adapter stopped by itself.')),
      (error: unknown) => ended(instance, error),
    );
    log('info', 'The chat service adapter started in this instance.');
  };

  const check = async (): Promise<void> => {
    if (closed) return;
    if (adapter !== null) {
      if (lock !== null && (await lock.check())) return schedule(CHAT_ADAPTER_CHECK_MS);
      log('warn', 'The instance lost the lock of the chat service adapter. The adapter stops.');
      await stopAdapter();
      return schedule(CHAT_ADAPTER_CHECK_MS);
    }
    if (refused) return;
    try {
      // A failure of the database here also comes to the catch, so the checks go on.
      lock ??= await deps.lock(lockName);
      // A different instance runs the adapter.
      if (lock === null) return schedule(CHAT_ADAPTER_CHECK_MS);
      await start(lock);
      schedule(CHAT_ADAPTER_CHECK_MS);
    } catch (error) {
      log('error', `The chat service adapter did not start. It tries again in ${CHAT_ADAPTER_RETRY_MS / 1_000} seconds.`, error);
      await stopAdapter();
      schedule(CHAT_ADAPTER_RETRY_MS);
    }
  };

  // A new token starts the adapter again with the new value, also after a refused token.
  const removeListener = deps.secrets.onChange((name) => {
    if (!secretNames.has(name) || closed) return;
    timer?.cancel();
    step(async () => {
      await stopAdapter();
      refused = false;
      await check();
    });
  });

  step(check);

  return {
    async close() {
      closed = true;
      timer?.cancel();
      removeListener();
      await current;
      await stopAdapter();
    },
  };
}

/** A `fetch` that fails each outbox call after which `lock` is lost. The outbox call itself ran. */
function fenceOutbox(fetch: ChatAdapterDeps['fetch'], lock: HeldLock): ChatAdapterDeps['fetch'] {
  return async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(url).pathname.startsWith('/v1/adapter/outbox') && !(await lock.check())) {
      throw new Error('The instance lost the lock of the chat service adapter.');
    }
    return response;
  };
}

/**
 * A `fetch` that sends each call to the Fastify instance with `inject`, so a call of an adapter
 * in the instance needs no network and passes no proxy. An abort of the signal rejects the call.
 */
export function injectFetch(fastify: FastifyInstance): ChatAdapterDeps['fetch'] {
  return async (url, init) => {
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const { pathname, search } = new URL(url);
    const injected = fastify.inject({
      method: (init.method ?? 'GET') as 'GET' | 'POST',
      url: `${pathname}${search}`,
      headers: Object.fromEntries(new Headers(init.headers)),
      ...(typeof init.body === 'string' ? { payload: init.body } : {}),
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const response = await Promise.race([injected, aborted]);
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(name, String(value));
    // A response with the status 204 must have no body.
    return new Response(response.body === '' ? null : response.body, { status: response.statusCode, headers });
  };
}
