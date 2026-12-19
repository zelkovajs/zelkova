import { LogLevel, SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { ConversationalAdapter, CredentialRefusedError } from '@zelkovajs/adapter-kit';
import type { IncomingEvent, KitOptions, OutgoingMessage } from '@zelkovajs/adapter-kit';

/** One envelope of Socket Mode, as `@slack/socket-mode` emits it with `slack_event`. */
export interface SlackEnvelope {
  type: string;
  body: SlackBody;
  ack: () => Promise<void>;
  retry_num?: number;
}

/** The fields of an envelope body that the adapter reads. */
export interface SlackBody {
  event_id?: string;
  event?: {
    type?: string;
    channel?: string;
    channel_type?: string;
    user?: string;
    text?: string;
    ts?: string;
    thread_ts?: string;
    bot_id?: string;
    subtype?: string;
  };
  type?: string;
  user?: { id?: string };
  actions?: Array<{ block_id?: string; value?: string }>;
}

/** The parts of the two Slack clients that the adapter uses. A test gives fakes. */
export interface SlackClients {
  socket: {
    on(event: 'slack_event', listener: (envelope: SlackEnvelope) => void): unknown;
    start(): Promise<unknown>;
    disconnect(): Promise<void>;
  };
  web: {
    auth: { test(): Promise<{ user_id?: string }> };
    chat: { postMessage(args: { channel: string; thread_ts?: string; text: string; blocks?: object[] }): Promise<unknown> };
    users: { info(args: { user: string }): Promise<{ user?: { is_email_confirmed?: boolean; profile?: { email?: string } } }> };
  };
}

export interface SlackAdapterOptions extends KitOptions {
  /** The bot token, `xoxb-...`. The default is `SLACK_BOT_TOKEN`. */
  botToken?: string;
  /** The app-level token with `connections:write`, `xapp-...`. The default is `SLACK_APP_TOKEN`. */
  appToken?: string;
  /**
   * Read the email of each Slack user, and send it as `verifiedEmail` if Slack confirmed it.
   * Set it when the registration has `autoLinkByEmail`. The default is true if
   * `SLACK_AUTO_LINK_BY_EMAIL` is `true`.
   */
  autoLinkByEmail?: boolean;
  /** Makes the two Slack clients. The default makes the real clients from the two tokens. */
  clients?: (tokens: { botToken: string; appToken: string }) => SlackClients;
}

/** The `block_id` of the buttons holds the thread, so a press goes back to the same thread. */
const BLOCK_PREFIX = 'zelkova:';
/** Slack retries an event within minutes. The adapter keeps each event ID this long. */
const SEEN_MS = 10 * 60_000;
const EMAIL_CACHE_MS = 10 * 60_000;
const SECTION_CHARS = 3_000;
const BUTTON_LABEL_CHARS = 75;
const WEB_TIMEOUT_MS = 10_000;
/** The Slack errors of a token that a new try cannot fix. `@slack/socket-mode` also stops on them. */
const REFUSED = new Set(['not_authed', 'invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'user_removed_from_team', 'team_disabled']);

function realClients({ botToken, appToken }: { botToken: string; appToken: string }): SlackClients {
  if (!botToken) throw new Error('Set SLACK_BOT_TOKEN, or give the botToken option.');
  if (!appToken) throw new Error('Set SLACK_APP_TOKEN, or give the appToken option.');
  return {
    socket: new SocketModeClient({ appToken, logLevel: LogLevel.ERROR }),
    // The default client tries again for about 30 minutes, with no timeout. That would hold
    // back the outbox loop of the kit, which has its own tries.
    web: new WebClient(botToken, { logLevel: LogLevel.ERROR, timeout: WEB_TIMEOUT_MS, retryConfig: { retries: 2 } }),
  };
}

/** Slack reads `&`, `<` and `>` as control characters in a message text. */
const escape = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const unescape = (text: string): string => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/** Splits a text into section texts of at most 3000 characters, and does not cut an entity such as `&amp;`. */
function sections(text: string): object[] {
  const blocks: object[] = [];
  let rest = text;
  while (rest.length > SECTION_CHARS) {
    let cut = SECTION_CHARS;
    const amp = rest.lastIndexOf('&', cut - 1);
    if (amp > cut - 5) cut = amp;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: rest.slice(0, cut) } });
    rest = rest.slice(cut);
  }
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: rest } });
  return blocks;
}

/** `<channel>:<thread timestamp>`, or the channel alone for a direct message without a thread. */
function place(thread: string): { channel: string; thread_ts?: string } {
  const colon = thread.indexOf(':');
  return colon === -1 ? { channel: thread } : { channel: thread.slice(0, colon), thread_ts: thread.slice(colon + 1) };
}

/**
 * The Slack adapter. It connects one Slack workspace to Zelkova in Socket Mode, so it needs no
 * public URL. It answers direct messages and mentions.
 */
export class SlackAdapter extends ConversationalAdapter {
  readonly #socket: SlackClients['socket'];
  readonly #web: SlackClients['web'];
  readonly #autoLink: boolean;
  /** The event ID of each recent event, with the time of its first delivery. */
  readonly #seen = new Map<string, number>();
  readonly #emails = new Map<string, { email: string | undefined; until: number }>();
  /** The last email lookup of each thread. The lookups of one thread run in order, so its events keep their order. */
  readonly #lookups = new Map<string, Promise<void>>();
  #botUser: string | undefined;
  #disconnect: Promise<void> | null = null;

  constructor(options: SlackAdapterOptions = {}) {
    super(options);
    const tokens = { botToken: options.botToken ?? process.env['SLACK_BOT_TOKEN'] ?? '', appToken: options.appToken ?? process.env['SLACK_APP_TOKEN'] ?? '' };
    const clients = (options.clients ?? realClients)(tokens);
    this.#socket = clients.socket;
    this.#web = clients.web;
    this.#autoLink = options.autoLinkByEmail ?? process.env['SLACK_AUTO_LINK_BY_EMAIL'] === 'true';
  }

  /** @throws {CredentialRefusedError} if Slack refuses a token. */
  async start(): Promise<void> {
    try {
      this.#botUser = (await this.#web.auth.test()).user_id;
      this.#socket.on('slack_event', (envelope) => this.#onEnvelope(envelope));
      await this.#socket.start();
    } catch (error) {
      const code = (error as { data?: { error?: unknown } } | null)?.data?.error;
      if (typeof code === 'string' && REFUSED.has(code)) throw new CredentialRefusedError(`Slack refused a token: ${code}.`, { cause: error });
      throw error;
    }
  }

  async send(thread: string, text: string): Promise<void> {
    await this.#web.chat.postMessage({ ...place(thread), text: escape(text) });
  }

  override async sendRich(thread: string, message: OutgoingMessage): Promise<void> {
    let text = escape(message.text);
    const blocks = sections(text);
    const link = message.link;
    if (link !== undefined && !message.text.includes(link.url)) {
      // The link gets a section of its own, so the split of a long text cannot cut it.
      const mrkdwn = `<${escape(link.url)}|${escape(link.label)}>`;
      text += `\n${mrkdwn}`;
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: mrkdwn } });
    }
    if (message.buttons !== undefined && message.buttons.length > 0) {
      blocks.push({
        type: 'actions',
        block_id: `${BLOCK_PREFIX}${thread}`,
        elements: message.buttons.map((button, i) => ({
          type: 'button',
          action_id: `zelkova-${i}`,
          text: { type: 'plain_text', text: button.label.slice(0, BUTTON_LABEL_CHARS) },
          value: button.action,
          ...(button.style && { style: button.style }),
        })),
      });
    }
    await this.#web.chat.postMessage({ ...place(thread), text, blocks });
  }

  /**
   * Sends a notice, such as the re-login notice, as a direct message to the Slack user. A
   * user ID as the channel opens the direct message of the app with that user. The link is
   * a button that opens the URL.
   */
  override async sendNotice(platformUser: string, message: OutgoingMessage): Promise<void> {
    let text = escape(message.text);
    const blocks = sections(text);
    const link = message.link;
    if (link !== undefined) {
      text += `\n<${escape(link.url)}|${escape(link.label)}>`;
      blocks.push({
        type: 'actions',
        // A press of a link button gives no event that the adapter reads: the block ID has no `zelkova:` prefix.
        elements: [{ type: 'button', action_id: 'zelkova-notice', text: { type: 'plain_text', text: link.label.slice(0, BUTTON_LABEL_CHARS) }, url: link.url }],
      });
    }
    await this.#web.chat.postMessage({ channel: platformUser, text, blocks });
  }

  /**
   * Disconnects from Slack, waits for the email lookups, and then stops the kit. Slack has an
   * acknowledgement for each event in a lookup already, so the kit must get it.
   */
  override async stop(): Promise<void> {
    this.#disconnect ??= this.#socket.disconnect().catch((error: unknown) => this.log(`The disconnect from Slack failed: ${String(error)}`));
    while (this.#lookups.size > 0) await Promise.all(this.#lookups.values());
    await Promise.all([super.stop(), this.#disconnect]);
  }

  #onEnvelope({ type, body, ack }: SlackEnvelope): void {
    // Acknowledge at once. Slack sends an event again about 3 seconds after an unacknowledged delivery.
    ack().catch((error: unknown) => this.log(`The acknowledgement to Slack failed: ${String(error)}`));
    if (type === 'events_api') {
      const event = body.event;
      if (body.event_id === undefined || this.#isDuplicate(body.event_id) || event?.user === undefined || event.channel === undefined) return;
      // The posts of a bot, this app too, have bot_id. An edit or a join has a subtype.
      if (event.bot_id !== undefined || event.subtype !== undefined) return;
      let thread: string;
      if (event.type === 'app_mention') thread = `${event.channel}:${event.thread_ts ?? event.ts}`;
      else if (event.type === 'message' && event.channel_type === 'im') thread = event.thread_ts === undefined ? event.channel : `${event.channel}:${event.thread_ts}`;
      else return;
      this.#forward({ thread, platformUser: event.user, text: this.#clean(event.text ?? '') });
    } else if (type === 'interactive' && body.type === 'block_actions') {
      const action = body.actions?.[0];
      const user = body.user?.id;
      if (user === undefined || action?.value === undefined || !action.block_id?.startsWith(BLOCK_PREFIX)) return;
      this.#forward({ thread: action.block_id.slice(BLOCK_PREFIX.length), platformUser: user, action: action.value });
    }
  }

  /** A retry has a new envelope ID but the same event ID. */
  #isDuplicate(eventId: string): boolean {
    const now = Date.now();
    for (const [id, at] of this.#seen) {
      if (now - at < SEEN_MS) break;
      this.#seen.delete(id);
    }
    if (this.#seen.has(eventId)) return true;
    this.#seen.set(eventId, now);
    return false;
  }

  /** Removes the mention of the bot, and reads the escaped control characters. */
  #clean(text: string): string {
    const withoutMention = this.#botUser === undefined ? text : text.replaceAll(`<@${this.#botUser}>`, '');
    return unescape(withoutMention).trim();
  }

  #forward(event: IncomingEvent): void {
    if (!this.#autoLink) return this.receive(event);
    const next = (this.#lookups.get(event.thread) ?? Promise.resolve()).then(async () => {
      const verifiedEmail = await this.#email(event.platformUser);
      this.receive(verifiedEmail === undefined ? event : { ...event, verifiedEmail });
    });
    this.#lookups.set(event.thread, next);
    void next.then(() => {
      if (this.#lookups.get(event.thread) === next) this.#lookups.delete(event.thread);
    });
  }

  /** The email of a Slack user, only if Slack confirmed it (`is_email_confirmed`). */
  async #email(user: string): Promise<string | undefined> {
    const cached = this.#emails.get(user);
    if (cached !== undefined && cached.until > Date.now()) return cached.email;
    try {
      const info = await this.#web.users.info({ user });
      const email = info.user?.is_email_confirmed === true ? info.user.profile?.email || undefined : undefined;
      this.#emails.set(user, { email, until: Date.now() + EMAIL_CACHE_MS });
      return email;
    } catch (error) {
      this.log(`users.info failed for the Slack user ${user}: ${String(error)}`);
      return undefined;
    }
  }
}
