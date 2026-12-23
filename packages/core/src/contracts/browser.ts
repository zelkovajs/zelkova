import type { BrowserStatus } from '@zelkovajs/adapter-kit/contracts';

import type { AccountId, Timestamp } from './ids.js';

// The types of browser connections that the console reads, so the core contracts hold
// them. `BrowserConnectionList` and `IssuedSessionFileKey` are the bodies of
// `/v1/browser-connections`.

export type { BrowserStatus };

export interface BrowserConnection {
  name: string; adapter: string; origins: string[]; loginUrl: string;
  owner: AccountId | null; status: BrowserStatus;
  inUse: boolean;                   // false when the code no longer declares the connection
  // paused: a suspension of the owner paused the check record. A reactivation does not turn it on
  // again. setOwner, setCheck or a start does, while the owner is active.
  check: { cron: string; timezone: string; paused: boolean } | null;
  lastCheck: { at: Timestamp; ok: boolean } | null;
  expiredAt: Timestamp | null;
  session: { updatedAt: Timestamp; updatedBy: AccountId | null } | null; // never the session itself
}

export interface BrowserConnectionList {
  items: BrowserConnection[];
}

/** The one-time public key of a session file (#887): X25519, SPKI DER as base64url. */
export interface IssuedSessionFileKey {
  publicKey: string;
  expiresAt: Timestamp;
  /** The ticket of `zelkova-browser login --ticket` (#913): the connection, the instance URL, the key, the login URL, the origins and the expiry. */
  ticket: string;
  /** The command line of the login, with the `@zelkovajs/adapter-browser` version of the instance. */
  command: string;
}

/** The prefix of the name of a re-login wait. `ctx.waitForInput` refuses a name with it. */
export const RELOGIN_PREFIX = 'relogin:';

/**
 * True for the failed session check of a browser adapter: `source_unavailable` with
 * `details.reason = 'credential_rejected'` and a `details.connection`. A different
 * adapter can reject a credential too, but it gives no connection.
 */
export function isReloginFailure(code: string, details: Readonly<Record<string, unknown>> | undefined): boolean {
  return code === 'source_unavailable' && details?.['reason'] === 'credential_rejected' && typeof details['connection'] === 'string';
}

/**
 * One input event of the login view (#417), from the console to the core. Decision
 * 0008, check 6, gives the table: the core maps each event to the `Input` domain of
 * CDP. The modifier bits are Alt 1, Ctrl 2, Meta 4 and Shift 8.
 */
export type LoginViewInput =
  | { type: 'key'; key: string; code: string; keyCode: number; text: string; modifiers: number }
  | { type: 'text'; text: string }
  | { type: 'mousedown' | 'mouseup' | 'mousemove'; x: number; y: number; button: number; buttons: number; clickCount: number; modifiers: number }
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }
  /** A move of the relayed page in its history (#885). The console gives no URL. */
  | { type: 'back' | 'forward' }
  /** A drag of a scrollbar: the new scroll position of the page, in CSS pixels (#885). */
  | { type: 'scroll'; x: number; y: number }
  /** A copy of the person: the core answers with `copied` (#910). */
  | { type: 'copy' };

/**
 * One text message of the login view WebSocket, from the core to the console. Each
 * binary message is one JPEG frame of the screen.
 */
export type LoginViewMessage =
  | { type: 'ready'; width: number; height: number }
  | { type: 'busy'; by: string }
  | { type: 'saved' }
  | { type: 'closed'; reason: 'cancelled' | 'timeout' | 'error' }
  /** The URL of the relayed page, and its history in each direction (#885). */
  | { type: 'page'; url: string; back: boolean; forward: boolean }
  /** The scroll position and the size of the relayed page, in CSS pixels (#885). */
  | { type: 'scroll'; x: number; y: number; width: number; height: number }
  /**
   * The answer to a `copy` event: the selected text of the page (#910). The text is empty
   * if nothing is selected or if the focused field is a password field.
   */
  | { type: 'copied'; text: string };
