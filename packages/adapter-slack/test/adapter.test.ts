import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CredentialRefusedError } from '@zelkovajs/adapter-kit';
import { fakeZelkova } from '@zelkovajs/adapter-kit/testing';
import type { FakeZelkova } from '@zelkovajs/adapter-kit/testing';
import { SlackAdapter } from '@zelkovajs/adapter-slack';
import type { SlackAdapterOptions, SlackBody, SlackClients } from '@zelkovajs/adapter-slack';

type Post = Parameters<SlackClients['web']['chat']['postMessage']>[0];
type Button = { action_id: string; text: { text: string }; value: string; style?: string };
type Block = { type: string; block_id?: string; text?: { text: string }; elements?: Button[] };

/** A fake of the Socket Mode client. `emit` delivers one envelope and returns its `ack` mock. */
class FakeSocket extends EventEmitter {
  started = false;
  disconnected = false;
  async start(): Promise<void> {
    this.started = true;
  }
  async disconnect(): Promise<void> {
    this.disconnected = true;
  }
  deliver(type: string, body: SlackBody, retryNum?: number): ReturnType<typeof vi.fn> {
    const ack = vi.fn(async () => {});
    this.emit('slack_event', { type, body, ack, retry_num: retryNum });
    return ack;
  }
}

/** A fake of the Web API client. It records each post. */
class FakeWeb {
  posts: Post[] = [];
  people: Record<string, { is_email_confirmed?: boolean; profile?: { email?: string } }> = {};
  infoCalls = 0;
  auth = { test: async () => ({ user_id: 'UBOT' }) };
  chat = {
    postMessage: async (args: Post) => {
      this.posts.push(args);
      return { ok: true };
    },
  };
  users: SlackClients['web']['users'] = {
    info: async ({ user }) => {
      this.infoCalls++;
      return { user: this.people[user] };
    },
  };
}

let zelkova: FakeZelkova;
let adapter: SlackAdapter;
let done: Promise<void>;
let socket: FakeSocket;
let web: FakeWeb;

async function setup(options: SlackAdapterOptions = {}): Promise<void> {
  zelkova = await fakeZelkova();
  socket = new FakeSocket();
  web = new FakeWeb();
  adapter = new SlackAdapter({
    url: zelkova.url,
    credential: zelkova.credential,
    outboxWait: '1s',
    clients: () => ({ socket, web }),
    ...options,
  });
  done = adapter.run();
  done.catch(() => {});
  await vi.waitFor(() => expect(socket.started).toBe(true));
}

afterEach(async () => {
  await adapter.stop();
  await done;
  await zelkova.close();
});

const mention = (eventId: string, text: string, extra: object = {}): SlackBody => ({
  event_id: eventId,
  event: { type: 'app_mention', channel: 'C1', user: 'U1', text, ts: '1700000000.000100', ...extra },
});
const direct = (eventId: string, text: string, extra: object = {}): SlackBody => ({
  event_id: eventId,
  event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text, ts: '1700000000.000200', ...extra },
});
const buttonsOf = (post: Post | undefined): { blockId: string | undefined; buttons: Button[] } => {
  const actions = (post?.blocks as Block[] | undefined)?.find((block) => block.type === 'actions');
  return { blockId: actions?.block_id, buttons: actions?.elements ?? [] };
};
const press = (blockId: string | undefined, value: string | undefined, user: string): SlackBody => ({
  type: 'block_actions',
  user: { id: user },
  actions: [{ block_id: blockId, value }],
});

describe('the Slack adapter', () => {
  it('sends a mention in a channel with the thread <channel>:<ts>, and replies in that thread', async () => {
    await setup();
    zelkova.reply({ kind: 'message', text: 'Hello & welcome.' });
    const ack = socket.deliver('events_api', mention('Ev1', '<@UBOT> run the report'));
    expect(ack).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    expect(zelkova.received()).toEqual([{ thread: 'C1:1700000000.000100', platformUser: 'U1', message: { kind: 'text', text: 'run the report' } }]);
    expect(web.posts[0]).toEqual({ channel: 'C1', thread_ts: '1700000000.000100', text: 'Hello &amp; welcome.' });
  });

  it('keeps the thread of a mention inside a thread', async () => {
    await setup();
    socket.deliver('events_api', mention('Ev1', '<@UBOT> again', { ts: '1700000000.000900', thread_ts: '1700000000.000100' }));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    expect(zelkova.received()[0]?.thread).toBe('C1:1700000000.000100');
    expect(web.posts[0]?.thread_ts).toBe('1700000000.000100');
  });

  it('sends a direct message with the channel as the thread, and replies without a thread', async () => {
    await setup();
    socket.deliver('events_api', direct('Ev1', 'a &lt; b'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    expect(zelkova.received()).toEqual([{ thread: 'D1', platformUser: 'U1', message: { kind: 'text', text: 'a < b' } }]);
    expect(web.posts[0]).toEqual({ channel: 'D1', text: 'Received.' });
  });

  it('ignores the posts of a bot, an edit and a message in a channel', async () => {
    await setup();
    socket.deliver('events_api', direct('Ev1', 'from a bot', { bot_id: 'B1' }));
    socket.deliver('events_api', direct('Ev2', 'an edit', { subtype: 'message_changed' }));
    socket.deliver('events_api', direct('Ev3', 'in a channel', { channel_type: 'channel' }));
    socket.deliver('events_api', direct('Ev4', 'last'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    expect(zelkova.received().map((r) => r.message)).toEqual([{ kind: 'text', text: 'last' }]);
  });

  it('shows Start and Cancel for a confirm reply, and a press sends the confirm message of the session', async () => {
    await setup();
    zelkova.reply({ kind: 'confirm', text: 'Run the report?', sessionId: 'chs_01', workflow: 'report', input: {} });
    socket.deliver('events_api', mention('Ev1', '<@UBOT> run the report'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    const { blockId, buttons } = buttonsOf(web.posts[0]);
    expect(web.posts[0]?.thread_ts).toBe('1700000000.000100');
    expect(buttons.map((b) => [b.text.text, b.style])).toEqual([
      ['Start', 'primary'],
      ['Cancel', 'danger'],
    ]);

    const ack = socket.deliver('interactive', press(blockId, buttons[0]?.value, 'U1'));
    expect(ack).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(zelkova.received()).toHaveLength(2));
    expect(zelkova.received()[1]).toEqual({ thread: 'C1:1700000000.000100', platformUser: 'U1', message: { kind: 'confirm', sessionId: 'chs_01', start: true } });
  });

  it('shows two buttons for a question with { approve: boolean }, and a press by a different user sends the answer as that user', async () => {
    await setup();
    const answerSchema = { type: 'object', properties: { approve: { type: 'boolean' } }, required: ['approve'] };
    zelkova.push({
      id: '1',
      thread: 'C1:1700000000.000100',
      runId: 'run_01',
      kind: 'question',
      text: 'Approve the payment?',
      question: { waitId: 'wait_01', answerSchema, humanOnly: true, consoleUrl: 'https://z.example/runs/run_01' },
    });
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    const { blockId, buttons } = buttonsOf(web.posts[0]);
    expect(web.posts[0]).toMatchObject({ channel: 'C1', thread_ts: '1700000000.000100' });
    expect(buttons.map((b) => b.text.text)).toEqual(['Yes', 'No']);
    expect(web.posts[0]?.text).toContain('<https://z.example/runs/run_01|Open the run in the Zelkova console>');
    // The link has a section of its own, so the split of a long text cannot cut it.
    expect((web.posts[0]?.blocks as Block[]).filter((block) => block.type === 'section').at(-1)?.text?.text).toBe('<https://z.example/runs/run_01|Open the run in the Zelkova console>');

    socket.deliver('interactive', press(blockId, buttons[1]?.value, 'U2'));
    await vi.waitFor(() => expect(zelkova.received()).toHaveLength(1));
    expect(zelkova.received()[0]).toEqual({
      thread: 'C1:1700000000.000100',
      platformUser: 'U2',
      message: { kind: 'answer', runId: 'run_01', waitId: 'wait_01', value: { approve: false } },
    });
  });

  it('ignores a press of a button that the adapter did not post', async () => {
    await setup();
    socket.deliver('interactive', press('other-block', 'zk1.x', 'U1'));
    socket.deliver('events_api', direct('Ev1', 'last'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    expect(zelkova.received()).toHaveLength(1);
  });

  it('sends an event that Slack delivers twice to Zelkova once, and acknowledges both deliveries', async () => {
    await setup();
    const first = socket.deliver('events_api', direct('Ev1', 'hello'));
    const retry = socket.deliver('events_api', direct('Ev1', 'hello'), 1);
    socket.deliver('events_api', direct('Ev2', 'next'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(2));
    expect(zelkova.received().map((r) => r.message)).toEqual([
      { kind: 'text', text: 'hello' },
      { kind: 'text', text: 'next' },
    ]);
    expect(first).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
  });

  it('with autoLinkByEmail, sends the email of the user only if Slack confirmed it', async () => {
    await setup({ autoLinkByEmail: true });
    web.people = { U1: { is_email_confirmed: true, profile: { email: 'ann@example.com' } }, U2: { is_email_confirmed: false, profile: { email: 'bob@example.com' } } };
    socket.deliver('events_api', direct('Ev1', 'one'));
    socket.deliver('events_api', direct('Ev2', 'two', { user: 'U2' }));
    socket.deliver('events_api', direct('Ev3', 'three'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(3));
    expect(zelkova.received().map((r) => [r.platformUser, r.verifiedEmail])).toEqual([
      ['U1', 'ann@example.com'],
      ['U2', undefined],
      ['U1', 'ann@example.com'],
    ]);
    // The adapter keeps the email of U1 for a while, so it asks Slack once for each user.
    expect(web.infoCalls).toBe(2);
  });

  it('with autoLinkByEmail, sends the event without an email if users.info fails', async () => {
    await setup({ autoLinkByEmail: true });
    web.users.info = async () => {
      throw new Error('ratelimited');
    };
    socket.deliver('events_api', direct('Ev1', 'one'));
    socket.deliver('events_api', direct('Ev2', 'two'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(2));
    expect(zelkova.received().map((r) => [(r.message as { text: string }).text, r.verifiedEmail])).toEqual([
      ['one', undefined],
      ['two', undefined],
    ]);
  });

  it('with autoLinkByEmail, a stop waits for an email lookup, and the event reaches Zelkova', async () => {
    await setup({ autoLinkByEmail: true });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    web.users.info = async () => {
      await held;
      return { user: { is_email_confirmed: true, profile: { email: 'ann@example.com' } } };
    };
    socket.deliver('events_api', direct('Ev1', 'one'));
    const stopped = adapter.stop();
    release();
    await stopped;
    expect(zelkova.received().map((r) => r.verifiedEmail)).toEqual(['ann@example.com']);
  });

  it('without autoLinkByEmail, does not read the email', async () => {
    await setup();
    web.people = { U1: { is_email_confirmed: true, profile: { email: 'ann@example.com' } } };
    socket.deliver('events_api', direct('Ev1', 'one'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    expect(zelkova.received()[0]?.verifiedEmail).toBeUndefined();
    expect(web.infoCalls).toBe(0);
  });

  it('splits a long text into sections of at most 3000 characters, and does not cut an entity', async () => {
    await setup();
    zelkova.reply({ kind: 'confirm', text: `${'a'.repeat(2998)}&${'b'.repeat(10)}`, sessionId: 'chs_01', workflow: 'report', input: {} });
    socket.deliver('events_api', direct('Ev1', 'go'));
    await vi.waitFor(() => expect(web.posts).toHaveLength(1));
    const sections = (web.posts[0]?.blocks as Block[]).filter((block) => block.type === 'section').map((block) => block.text?.text ?? '');
    expect(sections.map((s) => s.length)).toEqual([2998, 15]);
    expect(sections[1]?.startsWith('&amp;')).toBe(true);
  });

  it('acceptance 44 of Browser connections: sends a notice as one direct message to the Slack user, with a button that opens the link', async () => {
    await setup();
    const url = 'https://zelkova.test/connections/portal/login';
    zelkova.push({ id: '1', kind: 'notice', account: 'acc_01', platformUser: 'U7', text: 'Log in to portal again.', url });
    await vi.waitFor(() => expect(zelkova.acked()).toContain('1'));
    expect(web.posts).toHaveLength(1);
    const post = web.posts[0];
    // The user ID as the channel gives the direct message of the app, with no thread.
    expect(post).toMatchObject({ channel: 'U7', text: `Log in to portal again.\n<${url}|Open the link>` });
    expect(post?.thread_ts).toBeUndefined();
    const actions = (post?.blocks as Array<{ type: string; elements?: Array<{ type: string; url?: string; text: { text: string } }> }>).find(
      (block) => block.type === 'actions',
    );
    expect(actions?.elements).toEqual([{ type: 'button', action_id: 'zelkova-notice', text: { type: 'plain_text', text: 'Open the link' }, url }]);
    // A press of the link button sends nothing to Zelkova.
    socket.deliver('interactive', press(undefined, undefined, 'U7'));
    expect(zelkova.received()).toEqual([]);
  });

  it('disconnects from Slack at stop', async () => {
    await setup();
    await adapter.stop();
    expect(socket.disconnected).toBe(true);
  });

  it('throws CredentialRefusedError from run when Slack refuses a token, and each other error as it is', async () => {
    for (const [code, refused] of [['invalid_auth', true], ['ratelimited', false]] as const) {
      zelkova = await fakeZelkova();
      socket = new FakeSocket();
      web = new FakeWeb();
      web.auth.test = async () => {
        throw Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });
      };
      adapter = new SlackAdapter({ url: zelkova.url, credential: zelkova.credential, clients: () => ({ socket, web }) });
      const error: unknown = await adapter.run().catch((e: unknown) => e);
      expect(error instanceof CredentialRefusedError).toBe(refused);
      expect(socket.started).toBe(false);
      done = Promise.resolve();
      if (!refused) break;
      await adapter.stop();
      await zelkova.close();
    }
  });
});
