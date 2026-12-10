import type { AccountId, GrantId, AdapterRegistrationId, ScheduleId, RequestId, Timestamp } from './ids.js';
import type { Permission } from './permissions.js';

export type Trigger = 'api' | 'mcp' | 'chat' | 'schedule';

export interface Caller {
  /** The account whose permissions apply. Always set; there are no anonymous runs. */
  accountId: AccountId;
  accountKind: 'person' | 'service';
  /** How the request arrived. Recorded on the run. Permission checks read it for two rules only:
   *  zelkova: permissions need kind 'session', and humanOnly waits need 'session' or 'adapter'. */
  via:
    | { kind: 'session' }                                  // console or web app, signed in
    | { kind: 'grant'; grantId: GrantId; clientName: string } // OAuth client, e.g. an MCP client
    | { kind: 'adapter'; adapterId: AdapterRegistrationId; platformUserId: string }
    | { kind: 'service-credentials' }                      // service account, e.g. CI
    | { kind: 'schedule'; scheduleId: ScheduleId };
  /** Set when the request came through a client grant: permissions are narrowed to this set. */
  grantScope?: ReadonlySet<Permission>;
}

export interface InternalRequest {
  requestId: RequestId;
  receivedAt: Timestamp;
  trigger: Trigger;
  caller: Caller;
  /** The workflow to run. Always explicit: the router never guesses. */
  workflow: string;
  input: unknown; // validated by the router against the workflow's input schema
  /** Optional client-supplied key: a second request with the same key returns the first run. */
  idempotencyKey?: string;
  /** For chat: where questions and results are relayed. */
  thread?: { adapterId: AdapterRegistrationId; threadId: string };
  /** Milestone 7: set by the scheduler for a record that a module keeps. */
  managedBy?: 'browser';
}
