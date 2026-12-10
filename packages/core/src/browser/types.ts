import type { AccountId, BrowserConnection, Caller, IssuedUploadCode } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';
import type { BrowserSessions, StorageState } from '@zelkovajs/adapter-kit/contracts';

// The types in this file are copied from SPECS.md, section "Browser connections", part
// "2. Public interface". `openLoginView` and `LoginView` come with the login view (#417).
// The core contracts hold `BrowserConnection`, because the console reads it.

export type { BrowserConnection };

export interface BrowserConnections {
  /** The connections that the caller owns; each connection for zelkova:adapters in a session. */
  list(caller: Caller): Promise<BrowserConnection[]>;
  get(caller: Caller | UploadCode, name: string): Promise<BrowserConnection>;
  /** zelkova:adapters in a session. Each change writes an admin entry. The owner must be an active person; otherwise invalid_input. */
  setOwner(caller: Caller, name: string, owner: AccountId | null): Promise<BrowserConnection>;
  setCheck(caller: Caller, name: string, check: { cron: string; timezone?: string } | null): Promise<BrowserConnection>;
  /**
   * `setOwner` and `setCheck` in one transaction, for `PATCH /v1/browser-connections/{name}`.
   * A change of both fields changes both or neither. The spec names no such method, so it is an addition.
   */
  update(
    caller: Caller,
    name: string,
    changes: { owner?: AccountId | null; check?: { cron: string; timezone?: string } | null },
  ): Promise<BrowserConnection>;
  /** The owner or zelkova:adapters, in a session. Deletes the session; the status becomes needs-login. */
  logOut(caller: Caller, name: string): Promise<void>;
  /** The owner or zelkova:adapters, in a session. The code shows once. */
  createUploadCode(caller: Caller, name: string): Promise<IssuedUploadCode>;
  /** The CLI login: checks the state on the worker, then saves it. A failed check is `invalid_input`, and nothing changes. */
  upload(caller: Caller | UploadCode, name: string, state: StorageState): Promise<BrowserConnection>;
}
export type UploadCode = { uploadCode: string };

export interface BrowserModule {
  connections: BrowserConnections;
  sessions: BrowserSessions;        // given to each browser adapter through bind
  store: StoreContribution;
}
