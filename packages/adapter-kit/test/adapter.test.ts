import { readFileSync, readdirSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationalAdapter, ZelkovaCallError } from '@zelkovajs/adapter-kit';
import type { IncomingEvent, KitOptions, NoticeOutboxItem, OutgoingMessage, RunOutboxItem } from '@zelkovajs/adapter-kit';
import { fakeZelkova } from '@zelkovajs/adapter-kit/testing';
import type { FakeZelkova } from '@zelkovajs/adapter-kit/testing';

import { decodeAction, encodeAction } from '../src/tokens.js';

import { ExampleAdapter } from './example-adapter.js';
import type { ChatClient } from './example-adapter.js';

type Post = { channel: string; text: string; buttons?: Array<{ label: string; value: string }> };
type Event = Parameters<Parameters<ChatClient['connect']>[0]>[0];

/** A chat platform in memory. `fail` makes a post throw. */
class FakeChat implements ChatClient {
  posts: Post[] = [];
  fail: (post: Post) => boolean = () => false;
  onPost: (post: Post) => Promise<void> | void = () => {};
  #emit: ((event: Event) => void) | null = null;
  async connect(onEvent: (event: Event) => void): Promise<void> {
    this.#emit = onEvent;
  }
  emit(event: Event): void {
    this.#emit?.(event);
  }
  async post(channel: string, text: string, buttons?: Post['buttons']): Promise<void> {
    const post: Post = { channel, text, ...(buttons && { buttons }) };
    await this.onPost(post);
    if (this.fail(post)) throw new Error('channel_not_found');
    this.posts.push(post);
  }
}

/** The sample adapter, with short waits and a record of the log lines. */
class TestAdapter extends ExampleAdapter {
  logs: string[] = [];
  protected override log(message: string): void {
    this.logs.push(message);
  }
  protected override delay(_ms: number, signal: AbortSignal): Promise<void> {
    return super.delay(1, signal);
  }
}

/** An adapter without sendRich and without sendNotice. */
class PlainAdapter extends ConversationalAdapter {
  sent: Array<{ thread: string; text: string }> = [];
  emit(event: IncomingEvent): void {
    this.receive(event);
  }
  async start(): Promise<void> {}
  async send(thread: string, text: string): Promise<void> {
    this.sent.push({ thread, text });
  }
}

/** An adapter with sendNotice. `failNotices` makes the first sends of a notice throw. */
class NoticeAdapter extends PlainAdapter {
  notices: Array<{ platformUser: string; message: OutgoingMessage }> = [];
  failNotices = 0;
  override async sendNotice(platformUser: string, message: OutgoingMessage): Promise<void> {
    if (this.failNotices > 0) {
      this.failNotices--;
      throw new Error('user_not_found');
    }
    this.notices.push({ platformUser, message });
  }
  protected override delay(_ms: number, signal: AbortSignal): Promise<void> {
    return super.delay(1, signal);
  }
}

const notice = (id: string): NoticeOutboxItem => ({
  id,
  kind: 'notice',
  account: 'acc_01',
  platformUser: 'U7',
  text: 'Log in to portal again.',
  url: 'https://zelkova.test/connections/portal/login',
});

let zelkova: FakeZelkova;
const running: Array<{ adapter: ConversationalAdapter; done: Promise<void> }> = [];

async function setup<A extends ConversationalAdapter>(make: (options: KitOptions) => A, options: KitOptions = {}): Promise<{ adapter: A; done: Promise<void> }> {
  zelkova ??= await fakeZelkova();
  const adapter = make({ url: zelkova.url, credential: zelkova.credential, outboxWait: '1s', ...options });
  const done = adapter.run();
  done.catch(() => {});
  running.push({ adapter, done });
  return { adapter, done };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

const item = (id: string, extra: Partial<RunOutboxItem> = {}): RunOutboxItem => ({
  id,
  thread: 'C1',
  runId: 'run_01',
  kind: 'result',
  text: `Item ${id}`,
  ...extra,
});

afterEach(async () => {
  for (const { adapter } of running.splice(0)) await adapter.stop();
  await zelkova?.close();
  zelkova = undefined as unknown as FakeZelkova;
});

describe('the adapter kit', () => {
  // #region fake
  it('1: sends a text to Zelkova and posts the reply to the same thread', async () => {
    const zelkova = await fakeZelkova();
    const chat = new FakeChat();
    const adapter = new ExampleAdapter(chat, { url: zelkova.url, credential: zelkova.credential });
    const done = adapter.run();

    zelkova.reply({ kind: 'message', text: 'Hello.' });
    chat.emit({ channel: 'C1:1700.1', user: 'U1', text: 'hi' });

    await vi.waitFor(() => expect(chat.posts).toEqual([{ channel: 'C1:1700.1', text: 'Hello.' }]));
    expect(zelkova.received()).toEqual([{ thread: 'C1:1700.1', platformUser: 'U1', message: { kind: 'text', text: 'hi' } }]);
    await adapter.stop();
    await done;
    await zelkova.close();
  });
  // #endregion fake

  it('sends the verified email when the adapter gives it', async () => {
    const { adapter } = await setup((o) => new PlainAdapter(o));
    adapter.emit({ thread: 'T', platformUser: 'U1', text: 'hi', verifiedEmail: 'ann@example.com' });
    await until(() => adapter.sent.length === 1);
    expect(zelkova.received()[0]?.verifiedEmail).toBe('ann@example.com');
  });

  it('2: handles the messages of one thread one at a time, in order', async () => {
    const chat = new FakeChat();
    const seen: number[] = [];
    chat.onPost = () => void seen.push(zelkova.received().length);
    await setup((o) => new TestAdapter(chat, o));
    for (const text of ['one', 'two', 'three']) chat.emit({ channel: 'C1', user: 'U1', text });
    await until(() => chat.posts.length === 3);
    expect(zelkova.received().map((r) => (r.message as { text: string }).text)).toEqual(['one', 'two', 'three']);
    // Each reply is posted before the next message goes to Zelkova.
    expect(seen).toEqual([1, 2, 3]);
  });

  it('handles different threads in parallel', async () => {
    const chat = new FakeChat();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    chat.onPost = (post) => (post.channel === 'A' ? held : undefined);
    await setup((o) => new TestAdapter(chat, o));
    chat.emit({ channel: 'A', user: 'U1', text: 'a' });
    chat.emit({ channel: 'B', user: 'U2', text: 'b' });
    await until(() => chat.posts.some((p) => p.channel === 'B'));
    release();
    await until(() => chat.posts.length === 2);
  });

  it('3: turns a Start press into a confirm message', async () => {
    const chat = new FakeChat();
    await setup((o) => new TestAdapter(chat, o));
    zelkova.reply({ kind: 'confirm', text: 'Run the report?', sessionId: 'chs_01', workflow: 'report', input: {} });
    chat.emit({ channel: 'C1', user: 'U1', text: 'run the report' });
    await until(() => chat.posts.length === 1);
    const buttons = chat.posts[0]?.buttons ?? [];
    expect(buttons.map((b) => b.label)).toEqual(['Start', 'Cancel']);
    chat.emit({ channel: 'C1', user: 'U1', buttonValue: buttons[0]?.value });
    await until(() => zelkova.received().length === 2);
    expect(zelkova.received()[1]?.message).toEqual({ kind: 'confirm', sessionId: 'chs_01', start: true });
  });

  it('4: posts a button for each choice of a boolean question, and sends the answer', async () => {
    const chat = new FakeChat();
    await setup((o) => new TestAdapter(chat, o));
    const answerSchema = { type: 'object', properties: { approve: { type: 'boolean' } }, required: ['approve'] };
    zelkova.push(item('1', { kind: 'question', text: 'Approve?', question: { waitId: 'wait_01', answerSchema, humanOnly: false, consoleUrl: 'https://z/runs/run_01' } }));
    await until(() => chat.posts.length === 1);
    const buttons = chat.posts[0]?.buttons ?? [];
    expect(buttons.map((b) => b.label)).toEqual(['Yes', 'No']);
    chat.emit({ channel: 'C1', user: 'U2', buttonValue: buttons[1]?.value });
    await until(() => zelkova.received().length === 1);
    expect(zelkova.received()[0]).toMatchObject({ platformUser: 'U2', message: { kind: 'answer', runId: 'run_01', waitId: 'wait_01', value: { approve: false } } });
    expect(zelkova.acked()).toEqual(['1']);
  });

  it('adds the console link to an approval question, and asks for a typed reply to each other question', async () => {
    const chat = new FakeChat();
    await setup((o) => new TestAdapter(chat, o));
    const approval = { type: 'object', properties: { approve: { type: 'boolean' }, note: { type: 'string' } }, required: ['approve'] };
    zelkova.push(item('1', { kind: 'question', text: 'Approve?', question: { waitId: 'wait_01', answerSchema: approval, humanOnly: true, consoleUrl: 'https://z/runs/run_01' } }));
    zelkova.push(item('2', { kind: 'question', text: 'Which date?', question: { waitId: 'wait_02', answerSchema: { type: 'object', properties: { date: { type: 'string' } }, required: ['date'] }, humanOnly: false, consoleUrl: 'https://z/runs/run_01' } }));
    await until(() => chat.posts.length === 2);
    expect(chat.posts[0]?.text).toContain('https://z/runs/run_01');
    expect(chat.posts[0]?.buttons).toHaveLength(2);
    expect(chat.posts[1]).toEqual({ channel: 'C1', text: 'Which date?\nReply in this thread with your answer.' });
  });

  it('5: without sendRich, posts a confirm reply as text with reply instructions', async () => {
    const { adapter } = await setup((o) => new PlainAdapter(o));
    // The confirm text of Zelkova holds the reply instruction with the configured yes and no words.
    const text = 'Run the report?\nReply "yes" to start it, or "no" to cancel.';
    zelkova.reply({ kind: 'confirm', text, sessionId: 'chs_01', workflow: 'report', input: {} });
    adapter.emit({ thread: 'T', platformUser: 'U1', text: 'run it' });
    await until(() => adapter.sent.length === 1);
    expect(adapter.sent[0]).toEqual({ thread: 'T', text });
  });

  it('without sendRich, posts the choices of a question as a line of text', async () => {
    const { adapter } = await setup((o) => new PlainAdapter(o));
    const answerSchema = { type: 'object', properties: { size: { enum: ['S', 'M', 'L'] } }, required: ['size'] };
    zelkova.push(item('1', { kind: 'question', text: 'Which size?', question: { waitId: 'wait_01', answerSchema, humanOnly: false, consoleUrl: 'https://z/runs/run_01' } }));
    await until(() => adapter.sent.length === 1);
    expect(adapter.sent[0]).toEqual({ thread: 'C1', text: 'Which size?\nReply with one of: S, M, L.' });
  });

  it('6: tries a failed item again, and acknowledges and logs it after five failures', async () => {
    const chat = new FakeChat();
    let tries = 0;
    chat.fail = (post) => post.text === 'Item 2' && ++tries > 0;
    const { adapter } = await setup((o) => new TestAdapter(chat, o));
    for (const id of ['1', '2', '3']) zelkova.push(item(id));
    await until(() => zelkova.acked().includes('3'));
    expect(tries).toBe(5);
    expect(chat.posts.map((p) => p.text)).toEqual(['Item 1', 'Item 3']);
    expect(zelkova.acked()).toEqual(['1', '2', '3']);
    expect(adapter.logs.some((line) => line.includes('outbox item 2'))).toBe(true);
  });

  it('7: posts an item again after a restart without an acknowledgement', async () => {
    const chat = new FakeChat();
    // The first adapter posts the item, and then hangs as if the process died before the ack.
    let first = true;
    chat.onPost = async () => {
      if (!first) return;
      first = false;
      chat.posts.push({ channel: 'C1', text: 'Item 1' });
      await new Promise(() => {});
    };
    zelkova = await fakeZelkova();
    const dead = new TestAdapter(chat, { url: zelkova.url, credential: zelkova.credential, outboxWait: '1s' });
    void dead.run();
    zelkova.push(item('1'));
    await until(() => chat.posts.length === 1);
    expect(zelkova.acked()).toEqual([]);
    await setup((o) => new TestAdapter(chat, o));
    await until(() => chat.posts.length === 2);
    expect(chat.posts.map((p) => p.text)).toEqual(['Item 1', 'Item 1']);
    await until(() => zelkova.acked().includes('1'));
  });

  it('8: stops with an error when Zelkova returns 401', async () => {
    const { adapter, done } = await setup((o) => new TestAdapter(new FakeChat(), o), { credential: 'zka_revoked' });
    await expect(done).rejects.toMatchObject({ status: 401 });
    expect(adapter.logs.some((line) => line.includes('refused the credential'))).toBe(true);
    await expect(done).rejects.toBeInstanceOf(ZelkovaCallError);
  });

  it('posts a short message after Zelkova stays unavailable', async () => {
    class FastPlainAdapter extends PlainAdapter {
      protected override delay(_ms: number, signal: AbortSignal): Promise<void> {
        return super.delay(1, signal);
      }
    }
    const { adapter } = await setup((o) => new FastPlainAdapter(o), { url: 'http://127.0.0.1:1' });
    adapter.emit({ thread: 'T', platformUser: 'U1', text: 'hi' });
    await until(() => adapter.sent.length === 1);
    expect(adapter.sent[0]?.text).toContain('temporarily unavailable');
  });

  it('ignores an action token that it cannot decode', async () => {
    const chat = new FakeChat();
    const { adapter } = await setup((o) => new TestAdapter(chat, o));
    chat.emit({ channel: 'C1', user: 'U1', buttonValue: 'zk1.garbage' });
    await until(() => adapter.logs.some((line) => line.includes('cannot decode')));
    expect(zelkova.received()).toEqual([]);
  });

  it('finishes the events in progress at stop()', async () => {
    const chat = new FakeChat();
    const { adapter, done } = await setup((o) => new TestAdapter(chat, o));
    chat.emit({ channel: 'C1', user: 'U1', text: 'hi' });
    await adapter.stop();
    await done;
    expect(chat.posts).toHaveLength(1);
    chat.emit({ channel: 'C1', user: 'U1', text: 'late' });
    expect(zelkova.received()).toHaveLength(1);
  });
});

describe('the notices', () => {
  it('acceptance 44 of Browser connections: gives a notice item to sendNotice with the link, and acknowledges it', async () => {
    const { adapter } = await setup((o) => new NoticeAdapter(o));
    zelkova.push(notice('1'));
    zelkova.push(item('2'));
    await until(() => zelkova.acked().includes('2'));
    expect(adapter.notices).toEqual([
      { platformUser: 'U7', message: { text: 'Log in to portal again.', link: { label: 'Open the link', url: 'https://zelkova.test/connections/portal/login' } } },
    ]);
    // A notice goes to the person, not to a thread.
    expect(adapter.sent).toEqual([{ thread: 'C1', text: 'Item 2' }]);
  });

  it('tries a failed notice again with the retry rule of a thread', async () => {
    const { adapter } = await setup((o) => {
      const made = new NoticeAdapter(o);
      made.failNotices = 2;
      return made;
    });
    zelkova.push(notice('1'));
    await until(() => zelkova.acked().includes('1'));
    expect(adapter.notices).toHaveLength(1);
  });

  it('an adapter without sendNotice does not ask for the notices, and gets the next item', async () => {
    const { adapter } = await setup((o) => new PlainAdapter(o));
    zelkova.push(notice('1'));
    zelkova.push(item('2'));
    await until(() => zelkova.acked().includes('2'));
    expect(adapter.sent).toEqual([{ thread: 'C1', text: 'Item 2' }]);
  });
});

describe('action tokens', () => {
  it('round-trips a confirmation and an answer within 200 characters', () => {
    const confirm = { kind: 'confirm', sessionId: 'chs_01J9Z8Y7X6W5V4T3S2R1Q0P9N8', start: false } as const;
    const answer = { kind: 'answer', runId: 'run_01J9Z8Y7X6W5V4T3S2R1Q0P9N8', waitId: 'wait_01J9Z8Y7X6W5V4T3S2R1Q0P9N8', value: { approve: true } } as const;
    for (const message of [confirm, answer]) {
      const token = encodeAction(message);
      expect(token.length).toBeLessThanOrEqual(200);
      expect(decodeAction(token)).toEqual(message);
    }
  });

  it('refuses a token that the kit did not issue', () => {
    expect(decodeAction('hello')).toBeNull();
    expect(decodeAction(`zk1.${Buffer.from('["c","acc_1",true]').toString('base64url')}`)).toBeNull();
    expect(decodeAction(`zk1.${Buffer.from('{"kind":"text"}').toString('base64url')}`)).toBeNull();
  });
});

describe('the package', () => {
  it('does not import @zelkovajs/core', () => {
    const dir = new URL('../src/', import.meta.url);
    for (const file of readdirSync(dir)) expect(readFileSync(new URL(file, dir), 'utf8')).not.toMatch(/from '@zelkovajs\/core/);
  });

  it('keeps no state on disk: the source does not import node:fs', () => {
    const dir = new URL('../src/', import.meta.url);
    for (const file of readdirSync(dir)) expect(readFileSync(new URL(file, dir), 'utf8')).not.toMatch(/from 'node:fs/);
  });
});
