import { setTimeout as sleep } from 'node:timers/promises';

import type { Duration } from './duration.js';
import { decodeAction, encodeAction } from './tokens.js';
import type { IncomingMessage, OutboxItem, Reply, RunOutboxItem } from './wire.js';

export interface IncomingEvent {
  /** The key of the adapter for the conversation, for example `<channel>:<thread ts>`. */
  thread: string;
  /** The user ID of the platform. */
  platformUser: string;
  /** A typed message. */
  text?: string;
  /** The action token of a pressed button, exactly as the kit issued it. */
  action?: string;
  /** Give it only when the platform vouches for the address. Zelkova can then link the user automatically. */
  verifiedEmail?: string;
}

export interface OutgoingMessage {
  text: string;
  buttons?: Array<{ label: string; action: string; style?: 'primary' | 'danger' }>;
  link?: { label: string; url: string };
}

export interface KitOptions {
  /** The URL of the Zelkova deployment. The default is `ZELKOVA_URL`. */
  url?: string;
  /** The `zka_...` credential of the adapter registration. The default is `ZELKOVA_ADAPTER_CREDENTIAL`. */
  credential?: string;
  /** The long poll of the outbox. The default is `30s`. Zelkova waits at most 30 seconds. */
  outboxWait?: Duration;
  /** The tries to post one outbox item. The default is 5. */
  maxDeliveryAttempts?: number;
  /** The function for each call to Zelkova. The default is the global `fetch`. Core gives one that calls the instance in process. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * The chat service refused a token of the adapter. A new try with the same token cannot
 * help. Throw it from `start`. Core then starts the adapter again only after a change of its secrets.
 */
export class CredentialRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CredentialRefusedError';
  }
}

/** An error response of Zelkova, or a network failure (`status` 0). */
export class ZelkovaCallError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ZelkovaCallError';
  }
}

const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const MAX_TOKEN_CHARS = 200;
const CHAT_RETRY_MS = [1_000, 3_000];
const MAX_BACKOFF_MS = 30_000;
const UNAVAILABLE_TEXT = 'Zelkova is temporarily unavailable. Please send your message again in a few minutes.';

function parseDuration(value: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(value);
  if (match === null) throw new Error(`Invalid duration "${value}". Use a whole number and a unit: ms, s, m, h or d.`);
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

const backoffMs = (attempt: number): number => Math.min(1_000 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
const isFatal = (error: unknown): boolean => error instanceof ZelkovaCallError && error.status === 401;
/** A failure that a later try can fix: the network, `429` or `5xx`. */
const isTransient = (error: unknown): boolean =>
  error instanceof ZelkovaCallError && (error.status === 0 || error.status === 429 || error.status >= 500);

/**
 * The buttons of a question whose answer is one boolean, or one choice of up to five values.
 * The answer is the value itself, or an object with the one required property.
 * Returns null for each other answer schema.
 */
function choicesOf(schema: object): Array<{ label: string; value: unknown }> | null {
  const leaf = (s: unknown): unknown[] | null => {
    if (typeof s !== 'object' || s === null) return null;
    const node = s as { type?: unknown; enum?: unknown };
    if (node.type === 'boolean') return [true, false];
    if (Array.isArray(node.enum) && node.enum.length > 0 && node.enum.length <= 5) return node.enum;
    return null;
  };
  const label = (v: unknown): string => (v === true ? 'Yes' : v === false ? 'No' : String(v));
  const top = leaf(schema);
  if (top !== null) return top.map((value) => ({ label: label(value), value }));
  const object = schema as { type?: unknown; properties?: Record<string, unknown>; required?: unknown };
  if (object.type !== 'object' || !Array.isArray(object.required) || object.required.length !== 1) return null;
  const key = String(object.required[0]);
  const values = leaf(object.properties?.[key]);
  return values?.map((value) => ({ label: label(value), value: { [key]: value } })) ?? null;
}

/**
 * The base class of a chat service adapter. The subclass connects to the platform in `start`, calls
 * `receive` for each event and posts to the platform in `send` and `sendRich`. The kit keeps no
 * state on disk.
 */
export abstract class ConversationalAdapter {
  readonly #url: string;
  readonly #credential: string;
  readonly #waitSeconds: number;
  readonly #maxDeliveryAttempts: number;
  readonly #fetch: NonNullable<KitOptions['fetch']>;
  /** The last event of each thread. The next event of the thread waits for it. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #abort = new AbortController();
  #running = false;
  #stopping: Promise<void> | null = null;
  #fatal: unknown = null;
  #loop: Promise<void> = Promise.resolve();
  #done: { resolve: () => void; reject: (error: unknown) => void } | null = null;
  /** The ID of the last outbox item that the kit posted, and of the last item that Zelkova acknowledged. */
  #posted: string | null = null;
  #acked: string | null = null;

  constructor(options: KitOptions = {}) {
    const url = options.url ?? process.env['ZELKOVA_URL'];
    const credential = options.credential ?? process.env['ZELKOVA_ADAPTER_CREDENTIAL'];
    if (!url) throw new Error('Set ZELKOVA_URL, or give the url option.');
    if (!credential) throw new Error('Set ZELKOVA_ADAPTER_CREDENTIAL, or give the credential option.');
    this.#url = url.replace(/\/+$/, '');
    this.#credential = credential;
    this.#waitSeconds = Math.ceil(parseDuration(options.outboxWait ?? '30s') / 1_000);
    this.#maxDeliveryAttempts = Math.max(1, options.maxDeliveryAttempts ?? 5);
    this.#fetch = options.fetch ?? fetch;
  }

  /** Connect to the platform and call this.receive for each event. */
  abstract start(): Promise<void>;
  /** Post plain text to a thread. */
  abstract send(thread: string, text: string): Promise<void>;
  /** Optional: post text with buttons and a link. Without it, the kit calls send with a text version. */
  sendRich?(thread: string, message: OutgoingMessage): Promise<void>;
  /**
   * Optional: send a notice as a direct message to one platform user, outside a run thread.
   * The message has a text and a link. With it, the kit asks Zelkova for the notice items.
   * Without it, the kit gets no notice item, and it logs and skips one that arrives.
   */
  sendNotice?(platformUser: string, message: OutgoingMessage): Promise<void>;

  /** Writes a line to the standard error. Override it to use your own logger. */
  protected log(message: string): void {
    console.error(`[adapter-kit] ${message}`);
  }

  /** Waits before a new try. `stop()` ends the wait early with an abort error. */
  protected async delay(ms: number, signal: AbortSignal): Promise<void> {
    await sleep(ms, undefined, { signal });
  }

  /** Returns as soon as the event is queued, so platform acknowledgement deadlines are met. */
  protected receive(event: IncomingEvent): void {
    if (this.#stopping !== null) return;
    const previous = this.#queues.get(event.thread) ?? Promise.resolve();
    const next = previous.then(() => this.#handle(event)).catch((error: unknown) => this.log(`An event of the thread ${event.thread} failed: ${String(error)}`));
    this.#queues.set(event.thread, next);
    void next.then(() => {
      if (this.#queues.get(event.thread) === next) this.#queues.delete(event.thread);
    });
  }

  /**
   * Starts the adapter and the outbox loop; resolves when stop() is called.
   * @throws {ZelkovaCallError} with the status 401 if Zelkova refuses the credential. Do not catch
   *   it at the top level of the service: Node.js then exits with a non-zero code.
   */
  async run(): Promise<void> {
    if (this.#running) throw new Error('The adapter runs already.');
    this.#running = true;
    const done = new Promise<void>((resolve, reject) => {
      this.#done = { resolve, reject };
    });
    await this.start();
    this.#loop = this.#outboxLoop();
    return done;
  }

  /** Stops new events, finishes the events in progress, acknowledges what the kit posted, and returns. */
  stop(): Promise<void> {
    this.#stopping ??= (async () => {
      this.#abort.abort();
      while (this.#queues.size > 0) await Promise.all(this.#queues.values());
      await this.#loop;
      if (this.#fatal === null) {
        try {
          await this.#ack();
        } catch (error) {
          this.log(`The last acknowledgement failed: ${String(error)}`);
        }
      }
      if (this.#fatal === null) this.#done?.resolve();
      else this.#done?.reject(this.#fatal);
    })();
    return this.#stopping;
  }

  /** Stops the kit after a `401`: a retry cannot help. */
  #fail(error: unknown): void {
    if (this.#fatal !== null) return;
    this.#fatal = error;
    this.log(`Zelkova refused the credential of the adapter. The adapter stops. ${String(error)}`);
    void this.stop();
  }

  /** Calls Zelkova. `stop()` aborts only a long poll: an event in progress and the last acknowledgement finish. */
  async #call<T>(method: 'GET' | 'POST', path: string, body: unknown, headers: Record<string, string>, timeoutMs: number, longPoll = false): Promise<T | null> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = longPoll ? AbortSignal.any([this.#abort.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#credential}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (longPoll && this.#abort.signal.aborted) throw error;
      throw new ZelkovaCallError(0, 'network', `The call to Zelkova failed: ${String(error)}`);
    }
    const text = await response.text();
    if (response.ok) return text === '' ? null : (JSON.parse(text) as T);
    let error: { code?: string; message?: string } = {};
    try {
      error = (JSON.parse(text) as { error?: typeof error }).error ?? {};
    } catch {
      // The body is not JSON. The status alone describes the error.
    }
    const retryAfter = Number(response.headers.get('retry-after'));
    throw new ZelkovaCallError(
      response.status,
      error.code ?? 'unknown',
      error.message ?? `Zelkova answered ${response.status}.`,
      Number.isFinite(retryAfter) && retryAfter >= 0 && response.headers.has('retry-after') ? retryAfter * 1_000 : undefined,
    );
  }

  async #handle(event: IncomingEvent): Promise<void> {
    let message: IncomingMessage;
    if (event.action !== undefined) {
      const decoded = decodeAction(event.action);
      if (decoded === null) {
        this.log(`The kit ignored an action token that it cannot decode, in the thread ${event.thread}.`);
        return;
      }
      message = decoded;
    } else if (event.text !== undefined && event.text !== '') {
      message = { kind: 'text', text: event.text };
    } else {
      return;
    }
    const headers: Record<string, string> = { 'zelkova-platform-user': event.platformUser };
    if (event.verifiedEmail !== undefined) headers['zelkova-verified-email'] = event.verifiedEmail;
    const path = `/v1/threads/${encodeURIComponent(event.thread)}/messages`;
    let reply: Reply | null;
    for (let attempt = 0; ; attempt++) {
      try {
        reply = await this.#call<Reply>('POST', path, message, headers, 120_000);
        break;
      } catch (error) {
        if (isFatal(error)) return this.#fail(error);
        if (!isTransient(error)) {
          const text = error instanceof ZelkovaCallError ? error.message : String(error);
          return this.send(event.thread, `Zelkova refused the message: ${text}`);
        }
        const wait = CHAT_RETRY_MS[attempt];
        if (wait === undefined) {
          this.log(`Zelkova is unavailable for the thread ${event.thread}: ${String(error)}`);
          return this.send(event.thread, UNAVAILABLE_TEXT);
        }
        // stop() does not end this wait, because stop() finishes each event in progress.
        await this.delay((error as ZelkovaCallError).retryAfterMs ?? wait, new AbortController().signal);
      }
    }
    if (reply !== null) await this.#post(event.thread, replyMessage(reply));
  }

  /** Posts with `sendRich`, or with `send` and a text version of the buttons and the link. */
  async #post(thread: string, message: OutgoingMessage & { hint?: string }): Promise<void> {
    const { hint, ...rich } = message;
    if (this.sendRich !== undefined && (rich.buttons !== undefined || rich.link !== undefined)) return this.sendRich(thread, rich);
    const lines = [rich.text];
    if (rich.buttons !== undefined && hint !== undefined) lines.push(hint);
    // An approval question of Zelkova holds the console link in its text already.
    if (rich.link !== undefined && !rich.text.includes(rich.link.url)) lines.push(`${rich.link.label}: ${rich.link.url}`);
    return this.send(thread, lines.join('\n'));
  }

  async #ack(): Promise<void> {
    const upTo = this.#posted;
    if (upTo === null || upTo === this.#acked) return;
    await this.#call('POST', '/v1/adapter/outbox/ack', { upTo }, {}, 30_000);
    this.#acked = upTo;
  }

  async #outboxLoop(): Promise<void> {
    let failures = 0;
    while (!this.#abort.signal.aborted) {
      try {
        await this.#ack();
        const query = new URLSearchParams({ wait: String(this.#waitSeconds) });
        if (this.#posted !== null) query.set('after', this.#posted);
        if (this.sendNotice !== undefined) query.set('kinds', 'notice');
        const page = await this.#call<{ items: OutboxItem[] }>('GET', `/v1/adapter/outbox?${query}`, undefined, {}, (this.#waitSeconds + 30) * 1_000, true);
        for (const item of page?.items ?? []) {
          // After a lost acknowledgement, Zelkova can send an item again that this process posted.
          if (this.#posted !== null && BigInt(item.id) <= BigInt(this.#posted)) continue;
          await this.#deliver(item);
          this.#posted = item.id;
          await this.#ack();
        }
        failures = 0;
      } catch (error) {
        if (this.#abort.signal.aborted) return;
        if (isFatal(error)) return this.#fail(error);
        failures++;
        this.log(`The outbox call failed: ${String(error)}`);
        try {
          await this.delay((error as ZelkovaCallError).retryAfterMs ?? backoffMs(failures), this.#abort.signal);
        } catch {
          return;
        }
      }
    }
  }

  /** Posts one item. After `maxDeliveryAttempts` failures, the kit logs the failure and goes on. */
  async #deliver(item: OutboxItem): Promise<void> {
    let target: string;
    let post: () => Promise<void>;
    if (item.kind === 'notice') {
      const sendNotice = this.sendNotice?.bind(this);
      if (sendNotice === undefined) {
        this.log(`The adapter has no sendNotice, so the kit skipped the notice ${item.id}: ${item.text}`);
        return;
      }
      target = `the platform user ${item.platformUser}`;
      const message: OutgoingMessage = { text: item.text, link: { label: 'Open the link', url: item.url } };
      post = () => sendNotice(item.platformUser, message);
    } else {
      target = `the thread ${item.thread}`;
      const message = itemMessage(item);
      post = () => this.#post(item.thread, message);
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await post();
      } catch (error) {
        if (attempt >= this.#maxDeliveryAttempts) {
          this.log(`The kit gave up on the outbox item ${item.id} for ${target} after ${attempt} tries: ${String(error)}`);
          return;
        }
        await this.delay(backoffMs(attempt), this.#abort.signal);
      }
    }
  }
}

function replyMessage(reply: Reply): OutgoingMessage & { hint?: string } {
  switch (reply.kind) {
    case 'confirm':
      return {
        text: reply.text,
        buttons: [
          { label: 'Start', action: encodeAction({ kind: 'confirm', sessionId: reply.sessionId, start: true }), style: 'primary' },
          { label: 'Cancel', action: encodeAction({ kind: 'confirm', sessionId: reply.sessionId, start: false }), style: 'danger' },
        ],
      };
    case 'link':
      return { text: reply.text, link: { label: 'Open the link', url: reply.url } };
    default:
      return { text: reply.text };
  }
}

function itemMessage(item: RunOutboxItem): OutgoingMessage & { hint?: string } {
  const question = item.question;
  if (item.kind !== 'question' || question === undefined) return { text: item.text };
  const link = question.humanOnly ? { label: 'Open the run in the Zelkova console', url: question.consoleUrl } : undefined;
  const choices = choicesOf(question.answerSchema);
  const buttons = choices?.map((choice) => ({
    label: choice.label,
    action: encodeAction({ kind: 'answer', runId: item.runId, waitId: question.waitId, value: choice.value }),
  }));
  if (buttons === undefined || buttons.some((button) => button.action.length > MAX_TOKEN_CHARS)) {
    return { text: `${item.text}\nReply in this thread with your answer.`, ...(link && { link }) };
  }
  return { text: item.text, buttons, hint: `Reply with one of: ${buttons.map((b) => b.label).join(', ')}.`, ...(link && { link }) };
}
