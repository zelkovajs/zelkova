// The wire types of the chat endpoint and the outbox. They are copies of the types in
// `@zelkovajs/core/contracts`, so the kit does not depend on the core.
// `packages/core/test/chat/kit-wire.test.ts` checks that each copy equals the type of the core.

export type ChatSessionId = `chs_${string}`;
export type RunId = `run_${string}`;
export type WaitId = `wait_${string}`;

/** A message to `POST /v1/threads/<thread>/messages`. */
export type IncomingMessage =
  | { kind: 'text'; text: string }
  | { kind: 'confirm'; sessionId: ChatSessionId; start: boolean }
  | { kind: 'answer'; runId: RunId; waitId: WaitId; value: unknown };

/** The response of `POST /v1/threads/<thread>/messages`. */
export type Reply =
  | { kind: 'message'; text: string }
  | { kind: 'question'; text: string }
  | { kind: 'confirm'; text: string; sessionId: ChatSessionId; workflow: string; input: unknown }
  | { kind: 'started'; text: string; runId: RunId }
  | { kind: 'link'; text: string; url: string };

/** An item of `GET /v1/adapter/outbox`: something to post to a thread. */
export interface OutboxItem {
  id: string;
  thread: string;
  runId: RunId;
  kind: 'question' | 'result' | 'failed' | 'cancelled';
  text: string;
  question?: { waitId: WaitId; answerSchema: object; humanOnly: boolean; consoleUrl: string };
}
