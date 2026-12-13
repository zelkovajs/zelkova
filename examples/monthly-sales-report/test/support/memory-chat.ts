import { expect } from 'vitest';

import { ConversationalAdapter } from '@zelkovajs/adapter-kit';
import type { OutgoingMessage } from '@zelkovajs/adapter-kit';

import { send } from './http.js';
import type { Session } from './http.js';

/** One post of the adapter to a thread of the platform. */
export interface Post extends OutgoingMessage {
  thread: string;
}

/** One direct message of the adapter to a platform user, outside a run thread. */
export interface Notice extends OutgoingMessage {
  platformUser: string;
}

/**
 * A chat service adapter for a chat platform in memory. The test types a message with `say` and
 * presses a button with `press`. The adapter keeps each post in `posts`, and each notice
 * in `notices`.
 */
export class MemoryChat extends ConversationalAdapter {
  readonly posts: Post[] = [];
  readonly notices: Notice[] = [];

  async start(): Promise<void> {}

  async send(thread: string, text: string): Promise<void> {
    this.posts.push({ thread, text });
  }

  override async sendRich(thread: string, message: OutgoingMessage): Promise<void> {
    this.posts.push({ thread, ...message });
  }

  override async sendNotice(platformUser: string, message: OutgoingMessage): Promise<void> {
    this.notices.push({ platformUser, ...message });
  }

  /** A person of the platform types a message in a thread. */
  say(thread: string, platformUser: string, text: string): void {
    this.receive({ thread, platformUser, text });
  }

  /** A person of the platform presses the button with this label on a post. */
  press(post: Post, platformUser: string, label: string): void {
    const button = post.buttons?.find((b) => b.label === label);
    expect(button, `The post has no button "${label}": ${post.text}`).toBeDefined();
    this.receive({ thread: post.thread, platformUser, action: button!.action });
  }

  /**
   * Waits up to 10 seconds for the first post to the thread after the first `after` posts
   * that `match` accepts, and returns it. A reply and an outbox item can arrive in either
   * order, so a test finds a post by its content.
   */
  async waitFor(thread: string, after: number, match: (post: Post) => boolean = () => true): Promise<Post> {
    const end = Date.now() + 10_000;
    for (;;) {
      const posts = this.posts.filter((post) => post.thread === thread);
      const found = posts.slice(after).find(match);
      if (found !== undefined) return found;
      if (Date.now() > end) throw new Error(`No matching post arrived in the thread ${thread}. Posts: ${JSON.stringify(posts)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** The number of posts to the thread. */
  count(thread: string): number {
    return this.posts.filter((post) => post.thread === thread).length;
  }

  protected override log(): void {}
}

/**
 * Links the platform user to the account of `session` with the six-digit code: the user
 * sends a message and gets a link, the person confirms the link on the web with a session,
 * and the user sends the code.
 */
export async function link(chat: MemoryChat, session: Session, thread: string, platformUser: string): Promise<void> {
  const before = chat.count(thread);
  chat.say(thread, platformUser, 'hello');
  const offer = await chat.waitFor(thread, before);
  expect(offer.link?.url).toMatch(/^http/);
  const token = offer.link!.url.slice(offer.link!.url.lastIndexOf('/') + 1);

  expect((await send(session, 'GET', `/v1/me/link-challenges/${token}`)).status).toBe(200);
  const confirmed = await send(session, 'POST', `/v1/me/link-challenges/${token}/confirm`);
  expect(confirmed.status).toBe(200);

  chat.say(thread, platformUser, confirmed.body.code as string);
  expect((await chat.waitFor(thread, before + 1)).text).toContain('Your chat account is now linked to your Zelkova account.');
}
