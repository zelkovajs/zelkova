import type { AccountId, AdapterRegistrationId, ChatSessionId, RunId, WaitId } from './ids.js';

// The wire types of the chat endpoint and the outbox, copied from SPECS.md, section "Chat session
// manager", part "2. Public interface". The adapter kit checks its own copies against them.

/** A thread is scoped to one adapter registration, or to the web for session callers. */
export type ThreadRef = { adapterId: AdapterRegistrationId | null; thread: string };

export type IncomingMessage =
  | { kind: 'text'; text: string }
  | { kind: 'confirm'; sessionId: ChatSessionId; start: boolean }        // a button press
  | { kind: 'answer'; runId: RunId; waitId: WaitId; value: unknown };   // a filled form or button

/** What the manager says back at once, in the POST response. */
export type Reply =
  | { kind: 'message'; text: string }
  | { kind: 'question'; text: string }                                       // a clarifying question
  | { kind: 'confirm'; text: string; sessionId: ChatSessionId; workflow: string; input: unknown }
  | { kind: 'started'; text: string; runId: RunId }
  | { kind: 'link'; text: string; url: string };

/** Something the adapter should post to a thread, or from milestone 7 a notice to one person. */
export type OutboxItem = RunOutboxItem | NoticeOutboxItem;

export interface RunOutboxItem {
  id: string;                          // the cursor value of this item
  thread: string;
  runId: RunId;
  kind: 'question' | 'result' | 'failed' | 'cancelled';
  text: string;
  question?: { waitId: WaitId; answerSchema: object; humanOnly: boolean; consoleUrl: string };
}

/** Milestone 7: a direct message to one linked person, outside a run thread, such as the re-login notice. */
export interface NoticeOutboxItem {
  id: string;
  kind: 'notice';
  account: AccountId;
  platformUser: string;                // the external ID of the linked identity on this adapter
  text: string;
  url: string;                         // a console link, such as the login view
}
