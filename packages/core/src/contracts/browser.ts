import type { BrowserStatus } from '@zelkovajs/adapter-kit/contracts';

import type { AccountId, Timestamp } from './ids.js';

// The types of SPECS.md, section "Browser connections", part "2. Public interface", that
// the console reads, so the core contracts hold them. `BrowserConnectionList` and
// `IssuedUploadCode` are the bodies of `/v1/browser-connections`.

export type { BrowserStatus };

export interface BrowserConnection {
  name: string; adapter: string; origins: string[]; loginUrl: string;
  owner: AccountId | null; status: BrowserStatus;
  inUse: boolean;                   // false when the code no longer declares the connection
  check: { cron: string; timezone: string } | null;
  lastCheck: { at: Timestamp; ok: boolean } | null;
  expiredAt: Timestamp | null;
  session: { updatedAt: Timestamp; updatedBy: AccountId | null } | null; // never the session itself
}

export interface BrowserConnectionList {
  items: BrowserConnection[];
}

/** The body of `POST /v1/browser-connections/{name}/upload-codes`. No later reply holds the code. */
export interface IssuedUploadCode {
  code: string;
  expiresAt: Timestamp;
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
