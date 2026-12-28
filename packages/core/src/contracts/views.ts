import type { ErrorCode } from './errors.js';
import type { AccountId, AdapterRegistrationId, GrantId, LinkId, RunId, ServiceCredentialId, Timestamp, WaitId } from './ids.js';
import type { Permission } from './permissions.js';
import type { Caller, Trigger } from './request.js';

// The response types of the `/v1` routes. A console, the built-in one or a custom one,
// reads these types. The compatibility rule of the public interfaces covers each of
// them. The module that owns each type exports it again.
// `LogView` and `LogPage` are in `log.ts`.

/** The status of a run. The runtime owns it. */
export type RunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';

/**
 * A run as a caller sees it: the body of `GET /v1/runs/{id}` and of
 * `POST /v1/workflows/{name}/runs`.
 */
export interface RunView {
  id: RunId; workflow: string; workflowVersion: number; status: RunStatus;
  trigger: Trigger;
  accountId?: AccountId;                              // #708: the starter; only in GET /v1/runs?all=true and ?account=<id>
  createdAt: Timestamp; startedAt: Timestamp | null; finishedAt: Timestamp | null;
  result?: unknown;                                   // only for the starter and zelkova:runs-all
  error?: { code: ErrorCode; step: string | null; message: string };
  cancelReason?: string;
  lost?: ('result' | 'error.message' | 'wait.question')[]; // #683, #710: each field whose value a lost data key encrypted; absent when nothing is lost
  restrictedModels: readonly string[] | null;         // milestone 5: runs.restricted_models; null before a restricted read
  restrictedContexts: readonly RestrictedContextRead[] | null; // milestone 5: runs.restricted_contexts; null before a restricted read
  wait?: { id: WaitId; name: string; question: string; answerSchema: object;
           timeoutAt: Timestamp | null; mayAnswer: boolean;
           relogin?: { connection: string; loginViewUrl: string } }; // milestone 7: a re-login wait; the console shows a link, not a form
}

/**
 * A restricted data context that a run read, and the models that the run may use after
 * that read. A run records each context once, at its first read.
 */
export interface RestrictedContextRead {
  name: string;
  models: readonly string[];
}

/** One page of runs: the body of `GET /v1/runs`. `next` is absent on the last page. */
export interface RunPage {
  items: RunView[];
  next?: string;
}

/**
 * The status of a step. `retrying` means that the last attempt failed and that the run
 * waits for the next attempt.
 */
export type StepStatus = 'retrying' | 'completed' | 'failed';

/**
 * One step of a run, with its attempts grouped under its name.
 */
export interface StepView {
  name: string;
  status: StepStatus;
  /** The number of attempts that the engine saved. */
  attempts: number;
  /** The start of the first attempt. */
  startedAt: Timestamp;
  /** The end of the last attempt. It is `null` while the step retries. */
  finishedAt: Timestamp | null;
  /** The decrypted result of a completed step. */
  result?: unknown;
  /** The error code of the last attempt of a step that failed or retries. */
  errorCode?: ErrorCode;
  /** #710: `['result']` if a lost data key encrypted the result. The view then has no `result`. Absent when nothing is lost. */
  lost?: 'result'[];
}

/** The steps of a run in the order of their first attempt: the body of `GET /v1/runs/{id}/steps`. */
export interface StepList {
  items: StepView[];
}

/**
 * The status of a section. An open section has the status of its run, so it fails or is
 * cancelled with the run.
 */
export type SectionStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

/** A wait in a section, without its question and its answer. */
export interface SectionWait {
  name: string;
  status: 'open' | 'answered' | 'timed_out' | 'cancelled';
  /** Only on the approval of a tool call: the tool. */
  tool?: string;
}

/** One execution of `ctx.section` in a run. A section in a loop gives one item for each time. */
export interface SectionView {
  name: string;
  status: SectionStatus;
  /** The waits of the section, in order. Absent for a caller who may only answer the open wait of the run. */
  waits?: SectionWait[];
}

/** The sections of a run, in order: the body of `GET /v1/runs/{id}/sections`. */
export interface SectionList {
  items: SectionView[];
}

/** An arrow of a workflow diagram. The position 0 is the start, `n` is `sections[n - 1]`, and the position after the last section is the end. */
export interface WorkflowArrow {
  from: number;
  to: number;
  /** The condition of the path, as the code states it. Absent for a path without a condition. */
  when?: string;
}

/** The sections of a workflow in the order of its code, and each path between them. */
export interface WorkflowDiagram {
  sections: string[];
  arrows: WorkflowArrow[];
}

/**
 * A workflow with its input schema as a JSON Schema. `GET /v1/workflows` gives only the
 * workflows that the caller may start. `GET /v1/admin/schedules/workflows` gives each workflow.
 */
export interface StartableWorkflow {
  name: string;
  description: string;
  version: number;
  inputSchema: object;
  /** Absent for a workflow with no `ctx.section`. */
  diagram?: WorkflowDiagram;
}

/** The body of `GET /v1/workflows`. The list has no other page, so it has no `next`. */
export interface StartableWorkflowList {
  items: StartableWorkflow[];
}

export type SystemRole = 'owner' | 'admin' | 'member';
export type AccountStatus = 'invited' | 'active' | 'suspended';

/** An account. Identity owns it. */
export interface Account {
  id: AccountId;
  kind: 'person' | 'service';
  displayName: string;
  email: string | null;          // people only, lowercased
  serviceName: string | null;    // service accounts only, e.g. 'nightly-reports'
  status: AccountStatus;
  systemRole: SystemRole;        // service accounts are always 'member'
  appRoles: readonly string[];   // as stored; may include roles a deploy removed
  createdAt: Timestamp;
}

/**
 * The record that a person allowed one OAuth client to act for them. Identity owns it.
 * `scope` is `'all'` when the grant follows each permission of the account, now and later.
 */
export interface ClientGrant {
  id: GrantId; accountId: AccountId; clientId: string; clientName: string;
  scope: readonly Permission[] | 'all';
  createdAt: Timestamp; lastUsedAt: Timestamp | null; revokedAt: Timestamp | null;
}

/** The body of `GET /v1/me/grants`: the grants of the caller, the newest first, revoked grants included. */
export interface ClientGrantList {
  items: ClientGrant[];
}

/**
 * A registered chat service adapter, such as a Slack bot. Identity owns it. No response holds
 * its credential after the response of the registration or the rotation.
 */
export interface AdapterRegistration {
  id: AdapterRegistrationId; name: string; provider: string; tenant: string;
  autoLinkByEmail: boolean; status: 'active' | 'revoked';
  createdAt: Timestamp; lastUsedAt: Timestamp | null;
}

/**
 * The state of one entry of `chat.adapters`, as the instance that answers the request sees it (#845).
 * - `running`: an instance runs the adapter. `instance` is the ID of the instance that answers,
 *   or `null` for a different instance. That instance holds the lock of the adapter.
 * - `off`: no try ended yet, or the adapter stopped and waits for the next try.
 * - `failed`: the last try or run in this instance failed. The instance tries again after a delay.
 * - `refused`: the chat service refused a token. The adapter starts again after a change of its secrets.
 *
 * `error` is the last error of a `failed` or `refused` adapter. Zelkova removes from it each
 * secret value, the credential, each URL query and each word that looks like a token.
 */
export interface ChatAdapterState {
  registration: string; package: string;
  state: 'running' | 'off' | 'failed' | 'refused';
  instance: string | null; error: string | null;
}

/**
 * The body of `GET /v1/admin/adapters`: each registration, the newest first, revoked registrations
 * included. `inProcess` holds the state of each entry of `chat.adapters`, in the order of the configuration.
 */
export interface AdapterRegistrationList {
  items: AdapterRegistration[];
  inProcess: ChatAdapterState[];
}

/**
 * The body of `POST /v1/admin/adapters`: the new registration and its credential.
 * Only this response holds the credential.
 */
export interface RegisteredAdapter {
  registration: AdapterRegistration;
  credential: string;
}

/** The body of `POST /v1/admin/adapters/{id}/rotate`: the new credential. The old one fails at once. */
export interface RotatedAdapterCredential {
  credential: string;
}

/**
 * A chat account, such as a Slack user, linked to one Zelkova account. Identity owns it.
 * `externalId` is the user ID on the platform.
 */
export interface LinkedIdentity {
  id: LinkId; accountId: AccountId; provider: string; tenant: string;
  externalId: string; displayName: string | null;
  verifiedVia: 'oauth' | 'channel-code' | 'email-policy'; verifiedAt: Timestamp;
}

/** The body of `GET /v1/me/links` and of `GET /v1/admin/accounts/{id}/links`: the links of one account, the newest first. */
export interface LinkedIdentityList {
  items: LinkedIdentity[];
}

/** An account that a block names, in `LinkBlock`. */
export type LinkBlockAccount = Pick<Account, 'id' | 'displayName' | 'email'>;

/**
 * A chat account that the link by email does not link, because a person or an
 * administrator removed its link. Identity owns it. `displayName` is the name of the
 * chat account. `account` is the account of the removed link. Both are `null` for a
 * block from before the migration of issue #510. `displayName` is also `null` when the
 * link had no name.
 */
export interface LinkBlock {
  provider: string; tenant: string; externalId: string;
  displayName: string | null;
  account: LinkBlockAccount | null;
  blockedBy: LinkBlockAccount;
  createdAt: Timestamp;
}

/** One page of blocks, the newest first: the body of `GET /v1/admin/link-blocks`. `next` is absent on the last page. */
export interface LinkBlockPage {
  items: LinkBlock[];
  next?: string;
}

/**
 * The body of `POST /v1/me/links`: the URL of the sign-in page of the chat service. The
 * console opens it. The sign-in returns to `<publicUrl>/account/link-callback`.
 */
export interface LinkStart {
  url: string;
  expiresAt: Timestamp;
}

/** The body of `GET /v1/me/link-challenges/{token}`: the chat account that the link page names. */
export interface LinkChallenge {
  provider: string;
  displayName: string | null;
  expiresAt: Timestamp;
}

/**
 * The body of `POST /v1/me/link-challenges/{token}/confirm`: the six-digit code that
 * the person sends to the bot. Only this response holds the code.
 */
export interface LinkCode {
  code: string;
  expiresAt: Timestamp;
}

/**
 * One secret in `GET /v1/admin/secrets`, without its value. The system store owns it.
 * `ref` is the reference in the secret store. A reference is not a secret.
 */
export interface SecretView {
  name: string;
  /** The reference in the secret store. For the `database` store, it is the name of the secret. */
  ref: string;
  /** The modules that use the secret, for example `adapter:crm-db`. */
  usedBy: string[];
  updatedAt: Timestamp;
  updatedBy: AccountId;
  /** True if this instance holds a value for the name. */
  hasValue: boolean;
  /**
   * The last read on this instance. `code` is `null` after a good read. `reason` is
   * `details.reason` of a failed read, for example `data_key_lost`, else `null`.
   */
  lastRead: { at: Timestamp; code: ErrorCode | null; reason: string | null } | null;
}

/** The ID of the secret store adapter and the result of its last call. `none` for a store with no adapter. */
export interface SecretStoreView {
  id: string;
  state: 'ok' | 'unavailable' | 'unknown';
  code: ErrorCode | null;
  at: Timestamp | null;
}

/** The body of `GET /v1/admin/secrets`. */
export interface SecretList {
  items: SecretView[];
  store: SecretStoreView;
}

/** The body of `POST /v1/admin/secrets/reload`: the names whose value changed on this instance. */
export interface SecretReload {
  changed: string[];
}

/** The `health()` of the logger. The logger owns it. */
export interface LoggerHealth {
  status: 'ok' | 'degraded';
  buffered: number;
  droppedLast5m: number;
  /** The last failed batch insert. A later batch insert that succeeds sets it back to `null`. */
  lastWriteError: LoggerWriteError | null;
}

/** A failed batch insert of best-effort entries. The logger owns it. */
export interface LoggerWriteError {
  /** The time of the failure, from the clock of the logger. */
  at: Timestamp;
  /** The error code or the error name. The message can hold organization data, so health omits it. */
  error: string;
}

/**
 * One row of the `instances` table, in `runs.stats()`. The runtime owns it. `state` is
 * `stopped` after a clean shutdown, and `lost` when the instance has no heartbeat for
 * `runtime.instanceTimeout`.
 */
export interface InstanceView {
  id: string;
  host: string;
  version: string;
  startedAt: Timestamp;
  lastSeenAt: Timestamp;
  /** The runs that the instance executed at its last heartbeat. */
  running: number;
  state: 'live' | 'lost' | 'stopped';
  /** The logger health at the last heartbeat, or `null` if the row holds none. */
  logger: LoggerHealth | null;
}

/** The value of `runs.stats()`. The runtime owns it. */
export interface RunStats {
  byStatus: Record<RunStatus, number>;
  /** The age of the oldest queued run in seconds, or `null` if no run is queued. */
  oldestQueuedSeconds: number | null;
  instances: InstanceView[];
}

/**
 * The body of `GET /v1/admin/system`. The system store owns it. `masterKeyProvider` is
 * the ID of the provider, for example `env` or `gcp-kms`, and never a key or a key
 * reference. The body never holds a key, a key reference or a data key.
 */
export interface SystemInfo {
  masterKeyProvider: string;
  /** The last migration that the store applied, or `null` before the first one. */
  lastMigration: { id: string; appliedAt: Timestamp } | null;
  /** `runs.stats()`, or `null` if the caller does not hold `zelkova:runs-all`. */
  stats: RunStats | null;
}

/**
 * One data or storage adapter and the state of its connection, in
 * `GET /v1/admin/connections`. Access management owns it.
 */
export interface ConnectionView {
  adapter: string;
  kind: string;
  /** The name of the connection secret, or `null` when the adapter needs no credential. */
  secret: string | null;
  status: 'available' | 'unavailable';
  lastErrorCode: ErrorCode | null;
  lastErrorAt: Timestamp | null;
}

/** What an adapter reaches and what Zelkova can run on it. The adapter gives these facts, with no credential. */
export interface ConnectionDescription {
  /** `null` when the adapter gives no description, for example because it refuses its configuration. */
  type: 'database' | 'storage' | null;
  /** The source as names and values, for example the host. `null` when the adapter does not state it. */
  source: Array<{ name: string; value: string }> | null;
  /** `null` for a storage adapter: Zelkova can list, read, write and delete its files. Also `null` when `type` is `null`. */
  operations: Array<{ name: string; effect: 'read' | 'write'; /** For example the SQL statement. */ statement: string | null }> | null;
}

/** What the account of an adapter can access in the source, as the source states it. */
export type ConnectionGrants =
  | { status: 'read'; items: Array<{ name: string; rights: string[]; note: string | null }>; truncated: boolean }
  /** The adapter cannot read the grants of its source. */
  | { status: 'unsupported' }
  | { status: 'failed'; errorCode: ErrorCode };

/** The body of `GET /v1/admin/connections/<adapter>`. Access management owns it. */
export interface ConnectionDetails extends ConnectionView, ConnectionDescription {
  grants: ConnectionGrants;
}

/** One model and the state of its adapter, in `GET /v1/admin/connections`. The LLM provider owns it. */
export interface ModelConnectionView {
  name: string;
  kind: string;
  status: 'available' | 'unavailable';
  lastErrorCode: ErrorCode | null;
  lastErrorAt: Timestamp | null;
}

/**
 * The body of `GET /v1/admin/connections`: each data and storage adapter of the
 * application in `items`, and each registered model in `models`, in name order.
 */
export interface ConnectionList {
  items: ConnectionView[];
  models: ModelConnectionView[];
}

/**
 * The body of `GET /v1/admin/contexts`: what `tools.describe()` returns. Each data
 * context and each tool, in name order. The tools module owns it.
 */
export interface ToolsDescription {
  contexts: Array<{ name: string; restrictedModels: readonly string[] | null; adapters: readonly string[];
                    operations: Array<{ name: string; permissions: readonly Permission[]; effect: 'read' | 'write'; onSourceFailure: 'fail' | 'partial' }> }>;
  tools: Array<{ name: string; description: string; effect: 'read' | 'action'; permissions: readonly Permission[]; repeatSafe: boolean }>;
}

/** The permissions of a caller and where they come from. Access management owns it. */
export interface Explanation {
  permissions: Permission[];
  fromRoles: Record<string, Permission[]>;
  narrowedByGrant: boolean;
  sessionOnlyRemoved: Permission[];  // zelkova: permissions withheld because the caller has no session
  ignoredRoles: string[];            // assigned roles the roles file no longer defines
}

/** One link of `console.links`: an item of the sidebar and an entry on the Apps page of the console. */
export interface ConsoleLink {
  /** The text of the link. */
  label: string;
  /** A path on the origin of the console, such as `/services/`, or an `https` URL. */
  href: string;
}

/** The body of `GET /v1/me`: the account, how the request arrived, its permissions and the console settings. */
export interface Me {
  account: Account;
  via: Caller['via']['kind'];
  access: Explanation;
  /**
   * The settings of the console. `linkProviders` holds the chat services of
   * `identity.linkProviders`. The Connections page shows a button to link each one.
   */
  console: { links: readonly ConsoleLink[]; linkProviders: readonly string[] };
}

/**
 * An account as an administrator sees it. `unknownRoles` holds each name of `appRoles`
 * that the roles file does not define. Access management ignores these roles, and an
 * administrator can remove them.
 */
export interface AdminAccount extends Account {
  unknownRoles: string[];
}

/** An account in `GET /v1/admin/accounts`: an `AdminAccount` with its second factors. */
export interface ListedAdminAccount extends AdminAccount {
  /** The second factors of a person. `null` for a service account. */
  factors: AccountFactors | null;
}

/**
 * The second factors of a person, as counts and flags only. It holds no secret, no
 * passkey ID and no TOTP data.
 */
export interface AccountFactors {
  /** The count of the passkeys of the person. */
  passkeys: number;
  /** True after the first right TOTP code of the person. */
  totp: boolean;
  /** True if `identity.requireMfaForAdmins` is on and the person is an owner or an administrator. */
  required: boolean;
}

/** One page of accounts: the body of `GET /v1/admin/accounts`. `next` is absent on the last page. */
export interface AdminAccountPage {
  items: ListedAdminAccount[];
  next?: string;
}

/**
 * The body of `POST /v1/admin/accounts`: the invited account and its invitation URL.
 * Only this response holds the URL. No later response holds it again.
 */
export interface InvitedAccount {
  account: AdminAccount;
  inviteUrl: string;
}

/** The body of `POST /v1/admin/accounts/{id}/invitation`: the URL of the new invitation. */
export interface ReissuedInvitation {
  inviteUrl: string;
}

/**
 * The body of `POST /v1/admin/accounts/{id}/credentials`: a new client credential of a
 * service account. Only this response holds `clientSecret`.
 */
export interface IssuedServiceCredential {
  id: ServiceCredentialId;
  clientId: string;
  clientSecret: string;
}

/** An active client credential of a service account. No response holds its secret after the issue. */
export interface ServiceCredential {
  id: ServiceCredentialId;
  clientId: string;
  createdAt: Timestamp;
  lastUsedAt: Timestamp | null;
}

/** The body of `GET /v1/admin/accounts/{id}/credentials`: the active credentials, the newest first. */
export interface ServiceCredentialList {
  items: ServiceCredential[];
}

/** An account that holds a role, in `RoleView.accounts`. */
export type RoleHolder = Pick<Account, 'id' | 'kind' | 'displayName' | 'email' | 'status'>;

/** One role of the roles file, with its permissions and the accounts that hold it. */
export interface RoleView {
  name: string;
  description: string | null;
  permissions: Permission[];
  accounts: RoleHolder[];
}

/** The body of `GET /v1/admin/roles`: each role of the roles file, in name order. */
export interface RoleList {
  items: RoleView[];
}

/** The price of a model in USD for each million tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
}

/** What a model adapter can do. */
export interface ModelCapabilities {
  tools: boolean;
  structuredOutput: boolean;
  contextTokens: number;
  images: boolean;
}

/**
 * One registered model, in `GET /v1/admin/models`. `capabilities` is `null` for a model
 * whose adapter did not open.
 */
export interface ModelView {
  name: string;
  kind: string;
  allowed: boolean;
  available: boolean;
  /** The code of the last failed key read or adapter open, or `null` when none failed. */
  lastErrorCode: ErrorCode | null;
  lastErrorAt: Timestamp | null;
  capabilities: ModelCapabilities | null;
  price: ModelPrice | null;
}

/** The body of `GET /v1/admin/models`: each registered model, in name order. */
export interface ModelList {
  items: ModelView[];
}

/** What a budget limits: an account for a month, a workflow for a month, or one run of a workflow. */
export type BudgetScope = 'account' | 'workflow' | 'run';

/** One model budget. `target` is an account ID, a workflow name, or `*` for the default of the scope. */
export interface Budget { scope: BudgetScope; target: string; limitUsd: number; updatedBy: AccountId; updatedAt: Timestamp }

/** The body of `GET /v1/admin/budgets`: each budget, ordered by scope and target. */
export interface BudgetList {
  items: Budget[];
}

/** One group of the usage report. */
export interface UsageRow {
  key: string | null;                 // the account ID, the workflow name or the model name; null for chat calls by workflow
  costUsd: number; inputTokens: number; outputTokens: number; cachedInputTokens: number;
  calls: number;                      // each recorded adapter call, failed calls too
  failedCalls: number;                // the calls with an error_code; they add no tokens and no cost
}

/** The body of `GET /v1/admin/usage`: the usage of one month, the highest cost first. */
export interface UsageReport {
  month: string;
  groupBy: 'account' | 'workflow' | 'model';
  items: UsageRow[];
}
