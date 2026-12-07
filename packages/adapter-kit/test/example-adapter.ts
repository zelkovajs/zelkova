// The sample of the guide "Write a chat service adapter" on the documentation website.
// `adapter.test.ts` runs it against `fakeZelkova`.
// #region adapter
import { ConversationalAdapter } from '@zelkovajs/adapter-kit';
import type { KitOptions, OutgoingMessage } from '@zelkovajs/adapter-kit';

/** The client of a chat platform. A real adapter uses the SDK of the platform. */
export interface ChatClient {
  connect(onEvent: (event: { channel: string; user: string; text?: string; buttonValue?: string }) => void): Promise<void>;
  post(channel: string, text: string, buttons?: Array<{ label: string; value: string }>): Promise<void>;
}

export class ExampleAdapter extends ConversationalAdapter {
  constructor(
    private readonly client: ChatClient,
    options?: KitOptions,
  ) {
    super(options);
  }

  // How a message arrives: give each platform event to the kit.
  async start(): Promise<void> {
    await this.client.connect((event) =>
      this.receive({ thread: event.channel, platformUser: event.user, text: event.text, action: event.buttonValue }),
    );
  }

  // How to post a message.
  async send(thread: string, text: string): Promise<void> {
    await this.client.post(thread, text);
  }

  // Optional: post the buttons. The platform sends the value of a pressed button back to start().
  override async sendRich(thread: string, message: OutgoingMessage): Promise<void> {
    const buttons = message.buttons?.map((button) => ({ label: button.label, value: button.action }));
    const link = message.link;
    const text = link === undefined || message.text.includes(link.url) ? message.text : `${message.text}\n${link.url}`;
    await this.client.post(thread, text, buttons);
  }
}
// #endregion adapter
