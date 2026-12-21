import type { AccountId, BrowserConnection, Caller, IssuedSessionFileKey, IssuedUploadCode } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';
import type { BrowserSessions, StorageState } from '@zelkovajs/adapter-kit/contracts';

import type { LoginView } from './login-view.js';

// The types in this file are the public interface of browser connections.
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
   * A change of both fields changes both or neither.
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
  /**
   * The owner or zelkova:adapters, in a session. Creates a one-time X25519 key pair for a
   * session file (#887), and keeps the private key encrypted. The key lives `SESSION_FILE_TTL_MS`.
   */
  createSessionFileKey(caller: Caller, name: string): Promise<IssuedSessionFileKey>;
  /**
   * The owner or zelkova:adapters, in a session. Uses the key of the file once, decrypts
   * the file, checks the state on the worker, then saves it. A file that does not match a
   * valid key, or that does not decrypt, is `invalid_input` with `details.reason = 'session_file'`.
   */
  uploadSessionFile(caller: Caller, name: string, file: unknown): Promise<BrowserConnection>;
  /**
   * The login view (#417): the owner or zelkova:adapters, in a session. The viewport is at
   * most 1280 x 720. An abort of the signal stops the wait for a context. The view calls
   * `signedIn` at an interval. When it resolves false or throws, the view ends with `error`.
   * The view ends in the same way when the account is not active or the person lost the right.
   * @throws {ZelkovaError} `conflict` with `details.reason = 'busy'` and `details.by`, the
   *   display name of the person, when a login view of the connection is open.
   */
  openLoginView(caller: Caller, name: string, viewport: { width: number; height: number }, signal?: AbortSignal, signedIn?: () => Promise<boolean>): Promise<LoginView>;
}
export type UploadCode = { uploadCode: string };

export interface BrowserModule {
  connections: BrowserConnections;
  sessions: BrowserSessions;        // the port for each connection name, for the core only
  /** The port that `bind` gives the adapter of `connection`. A different name fails with `internal` (#824). */
  sessionsFor(connection: string): BrowserSessions;
  store: StoreContribution;
}
