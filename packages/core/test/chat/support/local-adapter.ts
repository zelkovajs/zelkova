import { ConversationalAdapter } from '@zelkovajs/adapter-kit';
import type { IncomingEvent, KitOptions } from '@zelkovajs/adapter-kit';

// A chat service adapter for `chat.adapters` in a test. The application loads it by its path.
// The test reads each instance through `globalThis`, so the test and the application share it.

export interface LocalAdapterState {
  instances: LocalAdapter[];
  sent: { thread: string; text: string }[];
}

export const local: LocalAdapterState = ((globalThis as { __localAdapter?: LocalAdapterState }).__localAdapter ??= { instances: [], sent: [] });

export default class LocalAdapter extends ConversationalAdapter {
  constructor(readonly options: KitOptions & Record<string, unknown>) {
    super({ ...options, outboxWait: '1s' });
    local.instances.push(this);
  }
  async start(): Promise<void> {}
  async send(thread: string, text: string): Promise<void> {
    local.sent.push({ thread, text });
  }
  say(event: IncomingEvent): void {
    this.receive(event);
  }
}
