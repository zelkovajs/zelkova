import { createHash, randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import type { Selectable } from 'kysely';
import { z } from 'zod';

import { ADAPTERS_PERMISSION, ZelkovaError, createIdGenerator, standardOutput, systemClock, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Caller, Clock, IdGenerator, OutputLine, Permission } from '../contracts/index.js';
import { isLoopbackHost } from '../browser-worker.js';
import { currentOperationCaller } from '../access/index.js';
import type { AccessManagement, AnswerRule, DeclaredPermissions } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import { loginViewUrl } from '../runtime/index.js';
import type { ReloginRuleSource, Relogins } from '../runtime/index.js';
import { checkCron } from '../scheduler/index.js';
import type { ManagedSchedules } from '../scheduler/index.js';
import type { EncContext, StoreConnection, StoreContribution, SystemStore, Transaction } from '../store/index.js';
import { createSessionFileKeys, filterStorageState, isBrowserAdapter, openSessionFile, SESSION_FILE_FORMAT } from '@zelkovajs/adapter-kit/contracts';
import type {
  BrowserConnectionConfig,
  BrowserDriver,
  BrowserLease,
  BrowserSessions,
  ConfiguredAdapter,
  SessionFile,
  StorageState,
} from '@zelkovajs/adapter-kit/contracts';

import { CHECK_SCHEDULE_PREFIX, CHECK_SESSION_WORKFLOW } from './check-session.js';
import type { CheckSessionStep } from './check-session.js';
import { createLeases } from './leases.js';
import { loginViewport, startLoginView } from './login-view.js';
import type { LoginView, LoginViewResult } from './login-view.js';
import type { LeaseHolder, LeasePurpose } from './leases.js';
import { browserMigrations, browserRetention } from './migrations.js';
import type { BrowserConnectionsTable } from './migrations.js';
import { resolveBrowserSettings } from './settings.js';
import type { BrowserSettingsInput } from './settings.js';
import type { BrowserConnection, BrowserConnections, BrowserModule } from './types.js';

// The browser module. This file holds the
// connection records, the sessions, the port of the browser adapters, the upload codes
// and the check of an upload, the rule of the re-login wait, the re-login notice, the
// session check on a schedule and the login view (#417).

export const BROWSER_MODULE = 'browser';

export const browserContribution: StoreContribution = {
  module: BROWSER_MODULE,
  migrations: browserMigrations,
  retention: browserRetention,
};

/** The pattern of a connection name. It has no `_`, because `connections:<name>` must match the permission pattern. */
export const CONNECTION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
/** The prefix of an upload code. */
export const UPLOAD_CODE_PREFIX = 'zbu_';
/** The life of an upload code. No setting changes it. */
export const UPLOAD_CODE_TTL_MS = 10 * 60_000;
/**
 * The life of the key of a session file (#887). The person can move the file to a
 * different computer before the upload, so it is longer than an upload code.
 */
export const SESSION_FILE_TTL_MS = 30 * 60_000;
/** How long a new login view waits for an old view of the same person to close. */
const OWN_VIEW_WAIT_MS = 10_000;
const OWN_VIEW_RETRY_MS = 250;
/** How long an upload code row stays after its expiry. */
const UPLOAD_CODE_PURGE_MS = 24 * 60 * 60_000;

/** One browser connection that the application module declares. */
export interface BrowserDeclaration {
  name: string;
  /** The adapter name in the application module. */
  adapter: string;
  origins: string[];
  loginUrl: string;
  maxContexts: number;
}

/** The permission that a browser operation of the connection needs. */
export function connectionPermission(name: string): Permission {
  return `connections:${name}`;
}

/**
 * The checks of startup step 2 on each browser adapter of the application module.
 * @throws {ZelkovaError} `invalid_input` with each problem in `details.problems`.
 */
export function defineBrowserConnections(adapters: Readonly<Record<string, ConfiguredAdapter>>): BrowserDeclaration[] {
  const problems: string[] = [];
  const byName = new Map<string, BrowserDeclaration>();
  for (const [adapter, configured] of Object.entries(adapters)) {
    if (typeof configured?.adapter !== 'function' || !isBrowserAdapter(configured.adapter)) continue;
    const config = (configured.config ?? {}) as Partial<BrowserConnectionConfig>;
    const name = config.connection;
    if (typeof name !== 'string' || !CONNECTION_NAME_PATTERN.test(name)) {
      problems.push(`The browser adapter "${adapter}" has a connection name that does not match ^[a-z][a-z0-9-]{0,62}$.`);
      continue;
    }
    const other = byName.get(name);
    if (other !== undefined) {
      problems.push(`The adapters "${other.adapter}" and "${adapter}" name the same browser connection "${name}".`);
      continue;
    }
    const origins: string[] = [];
    for (const item of Array.isArray(config.origins) ? config.origins : []) {
      const origin = originOf(item);
      if (origin === null) problems.push(`The browser connection "${name}" has the origin "${String(item)}", which is not an http or https origin.`);
      else origins.push(origin);
    }
    if (!Array.isArray(config.origins) || config.origins.length === 0) {
      problems.push(`The browser connection "${name}" has no allowed origin.`);
    }
    let loginOrigin: string | null;
    try {
      loginOrigin = typeof config.loginUrl === 'string' ? new URL(config.loginUrl).origin : null;
    } catch {
      loginOrigin = null;
    }
    if (loginOrigin === null || !origins.includes(loginOrigin)) {
      problems.push(`The loginUrl of the browser connection "${name}" is not on an allowed origin.`);
    }
    const maxContexts = config.maxContexts ?? 1;
    if (!Number.isSafeInteger(maxContexts) || maxContexts < 1) {
      problems.push(`The browser connection "${name}" has a maxContexts that is not a whole number of 1 or more.`);
    }
    byName.set(name, { name, adapter, origins, loginUrl: String(config.loginUrl), maxContexts });
  }
  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The browser connections have problems:\n- ${problems.join('\n- ')}`, { problems });
  }
  return [...byName.values()];
}

/** The origin of an http or https URL with no path, query, fragment or user; otherwise null. */
function originOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const plain = url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '' && url.password === '';
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !plain || !/^https?:\/\/[^/?#]+\/?$/.test(value)) return null;
  return url.origin;
}

/**
 * An `http:` origin sends the session cookies from the browser worker to the site in
 * clear text. A loopback host keeps them on one computer.
 * @returns one warning of the startup for each connection and each such origin.
 */
export function browserOriginWarnings(declarations: readonly BrowserDeclaration[]): string[] {
  return declarations.flatMap(({ name, origins }) =>
    origins
      .filter((origin) => origin.startsWith('http:') && !isLoopbackHost(new URL(origin).hostname))
      .map(
        (origin) =>
          `The browser connection "${name}" has the origin "${origin}", an http: origin, so the session cookies go from the browser worker to the site in clear text. This is safe only on a private network that no other host or tenant shares. If the site has TLS, use its https: origin.`,
      ),
  );
}

/** `connections:<name>` for each browser connection, for `DeclaredPermissions`. */
export function browserPermissions(declarations: readonly BrowserDeclaration[]): DeclaredPermissions {
  const declared = new Map<Permission, string[]>();
  for (const { name } of declarations) declared.set(connectionPermission(name), [`connection:${name}`]);
  return { all: () => declared };
}

/** The JSON of a session file. The fields of the encryption are base64url text. */
const sessionFileSchema = z.object({
  format: z.literal(SESSION_FILE_FORMAT),
  version: z.literal(1),
  connection: z.string(),
  publicKey: z.string().max(200),
  ephemeralKey: z.string().max(200),
  iv: z.string().max(100),
  ciphertext: z.string(),
  tag: z.string().max(100),
});

/** The `storageState` JSON of an upload. A cookie and an entry of `origins` keep each field of Playwright. */
const storageStateSchema = z.object({
  cookies: z.array(z.record(z.string(), z.unknown()).and(z.object({ domain: z.string() }))).max(10_000),
  origins: z
    .array(
      z.looseObject({
        origin: z.string(),
        localStorage: z.array(z.object({ name: z.string(), value: z.string() })),
        indexedDB: z.array(z.unknown()).optional(),
      }),
    )
    .max(1_000),
});

export interface BrowserOptions {
  store: Pick<SystemStore, 'db' | 'transaction' | 'crypto'>;
  /** The listener of `NOTIFY` for the leases. Without it, a waiting lease tries again each second. */
  connection?: Pick<StoreConnection, 'listen'>;
  logger: Pick<Logger, 'write' | 'writeInTx'>;
  access: Pick<AccessManagement, 'scope' | 'require' | 'effectivePermissions'>;
  /** The browser connections of the application module, from `defineBrowserConnections`. */
  declarations: readonly BrowserDeclaration[];
  /** The `browser` section of the configuration. */
  settings?: BrowserSettingsInput;
  /** The instance ID of Router and runs, for the lease rows. */
  instanceId: string;
  /** `server.publicUrl`, for the login view link of the re-login notice. */
  publicUrl?: string;
  clock?: Clock;
  ids?: IdGenerator;
  out?: OutputLine;
}

export interface RunningBrowser extends BrowserModule {
  /**
   * Startup step 7: adds a `needs-login` row for each new connection, writes the code
   * values of each declared connection, and marks each other row as not in use.
   */
  start(): Promise<void>;
  /**
   * Startup step 7: sets the rule source of the re-login waits. From then on, each save of
   * a session from a person answers the open re-login waits of the connection in its
   * transaction, and wakes their runs after the commit.
   */
  useRelogins(relogins: Relogins): void;
  /**
   * Startup step 7: sets the chat call of the re-login notice. From then on, each change of
   * a connection from `active` to `expired` sends one notice to its owner.
   */
  useNotices(notify: Notify): void;
  /**
   * Startup step 7: sets the records of the scheduler, and makes the check record of each
   * connection agree with its row. From then on, `setCheck` and `setOwner` change the
   * record in their transaction.
   */
  useSchedules(schedules: ManagedSchedules): Promise<void>;
  /** The step of the built-in workflow `zelkova.browser.check-session`. */
  checkSession: CheckSessionStep;
  /** The rule source of the re-login waits, for `createRuntime` before its executor starts. */
  reloginRule: ReloginRuleSource;
  /** Takes a context lease with no permission check, for the check of an upload, the scheduled check and the login view. */
  acquire(name: string, purpose: LeasePurpose, signal: AbortSignal, holder?: LeaseHolder): Promise<BrowserLease>;
  /** Closes each login view and releases each lease of this instance. The application calls it before the adapters close. */
  close(): Promise<void>;
  /**
   * The driver of each browser adapter, by connection. Startup step 6 sets each one from
   * `bind`. The upload check (#412), the scheduled check (#414) and the login view (#417) use them.
   */
  readonly drivers: Map<string, BrowserDriver>;
  /**
   * `completeLogin` of the testing module (#418): saves a session from the person with no
   * check on the worker, as a login does. It answers each open re-login wait of the
   * connection, and wakes their runs.
   */
  saveSession(name: string, state: StorageState, actor: AccountId): Promise<void>;
  /**
   * `seed` of the testing module (#623): makes the check record of the connection agree
   * with its row in the transaction, after the seed writes a new owner.
   */
  syncCheck(name: string, tx: Transaction): Promise<void>;
}

/** `chat.notify` of the chat session manager. */
export type Notify = (accountId: AccountId, notice: { text: string; url: string; key: string }) => Promise<void>;

type ConnectionRow = Pick<
  Selectable<BrowserConnectionsTable>,
  | 'name' | 'adapter' | 'origins' | 'login_url' | 'owner_id' | 'status' | 'in_use' | 'check_cron' | 'check_timezone'
  | 'last_check_at' | 'last_check_ok' | 'expired_at' | 'session_version' | 'session_updated_at' | 'session_updated_by'
> & { has_session: boolean; check_paused: boolean };

const VIEW_COLUMNS = [
  'name', 'adapter', 'origins', 'login_url', 'owner_id', 'status', 'in_use', 'check_cron', 'check_timezone',
  'last_check_at', 'last_check_ok', 'expired_at', 'session_version', 'session_updated_at', 'session_updated_by',
] as const;

function encContext(name: string): EncContext {
  return { table: 'browser_connections', column: 'session_enc', rowId: name };
}

function notFound(name: string): never {
  throw new ZelkovaError('not_found', 'The browser connection does not exist.', { connection: name });
}

function keyContext(hash: Buffer): EncContext {
  return { table: 'browser_upload_keys', column: 'private_key_enc', rowId: hash.toString('hex') };
}

/** The one error of a session file that has no key on this connection, or that does not decrypt. It quotes no part of the file. */
function badFile(): never {
  throw new ZelkovaError(
    'invalid_input',
    'The session file does not match a valid key of this connection. The key is used, expired or of a different connection, or the file changed. Sign in again with a new command line.',
    { reason: 'session_file' },
  );
}

function badCode(): never {
  throw new ZelkovaError('unauthenticated', 'The upload code is not valid. Create a new code.', { reason: 'upload_code' });
}

function sessionRequired(): never {
  throw new ZelkovaError('permission_denied', 'This action needs a caller that signed in with a session.', { reason: 'session_required' });
}

function viewOf(row: ConnectionRow): BrowserConnection {
  return {
    name: row.name,
    adapter: row.adapter,
    origins: [...row.origins],
    loginUrl: row.login_url,
    owner: row.owner_id as AccountId | null,
    status: row.status,
    inUse: row.in_use,
    check: row.check_cron !== null ? { cron: row.check_cron, timezone: row.check_timezone ?? 'UTC', paused: row.check_paused } : null,
    lastCheck: row.last_check_at !== null ? { at: row.last_check_at.toISOString(), ok: row.last_check_ok === true } : null,
    expiredAt: row.expired_at?.toISOString() ?? null,
    session:
      row.has_session && row.session_updated_at !== null
        ? { updatedAt: row.session_updated_at.toISOString(), updatedBy: row.session_updated_by as AccountId | null }
        : null,
  };
}

/** Creates the browser module. `start` runs at startup step 7. */
export function createBrowser(options: BrowserOptions): RunningBrowser {
  const settings = resolveBrowserSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createIdGenerator(clock);
  const out = options.out ?? standardOutput;
  const { store, logger, access } = options;
  const declared = new Map(options.declarations.map((d) => [d.name, d]));
  const drivers = new Map<string, BrowserDriver>();
  let relogins: Relogins | null = null;
  let notify: Notify | null = null;
  let schedules: ManagedSchedules | null = null;
  const publicUrl = (options.publicUrl ?? '').replace(/\/+$/, '');
  /** The open login views of this instance, with the connection and the person. `close` closes each one. */
  const views = new Map<LoginView, { name: string; actor: AccountId }>();

  const leases = createLeases({
    store,
    ...(options.connection !== undefined ? { connection: options.connection } : {}),
    settings,
    instanceId: options.instanceId,
    limitOf: (name) => declared.get(name)?.maxContexts ?? 1,
    clock,
    ids,
    out,
  });

  const selectRow = (db: Pick<SystemStore, 'db'>['db'] | Transaction) =>
    db.selectFrom('browser_connections').select([
      ...VIEW_COLUMNS,
      sql<boolean>`session_enc is not null`.as('has_session'),
      // A suspension of the owner disables the check record. A reactivation does not turn it on again (#607).
      // Before useSchedules, no record exists.
      (schedules === null
        ? sql<boolean>`false`
        : sql<boolean>`exists (select 1 from schedules where schedules.name = ${CHECK_SCHEDULE_PREFIX}::text || browser_connections.name and schedules.managed_by = ${BROWSER_MODULE} and not schedules.enabled)`
      ).as('check_paused'),
    ]);

  const rowOf = async (name: string, tx?: Transaction): Promise<ConnectionRow> => {
    let query = selectRow(tx ?? store.db).where('name', '=', name);
    if (tx !== undefined) query = query.forUpdate();
    return (await query.executeTakeFirst()) ?? notFound(name);
  };

  const audit = (tx: Transaction, actor: AccountId, action: string, name: string, meta: Record<string, string | number | boolean> = {}) =>
    logger.writeInTx(tx, { kind: 'admin', accountId: actor, outcome: 'ok', meta: { action, target: name, ...meta } });

  /**
   * Makes the check record of the connection agree with its row: one record for an
   * owner and a check setting, run as the owner. A connection that the code no longer
   * declares has no record.
   */
  const syncSchedule = async (tx: Transaction, row: Pick<ConnectionRow, 'name' | 'owner_id' | 'check_cron' | 'check_timezone' | 'in_use'>): Promise<void> => {
    if (schedules === null) return;
    const record = `${CHECK_SCHEDULE_PREFIX}${row.name}`;
    if (row.owner_id === null || row.check_cron === null || !row.in_use) {
      await schedules.remove(BROWSER_MODULE, record, tx);
      return;
    }
    await schedules.put(
      BROWSER_MODULE,
      {
        name: record,
        workflow: CHECK_SESSION_WORKFLOW,
        input: { connection: row.name },
        when: { cron: row.check_cron, timezone: row.check_timezone ?? 'UTC' },
        runAs: row.owner_id as AccountId,
        missed: 'skip',
        overlap: 'skip',
      },
      tx,
    );
  };

  /** True if the caller holds zelkova:adapters now. Only a session caller can hold it. */
  const holdsAdapters = async (caller: Caller): Promise<boolean> =>
    (await access.scope(() => access.effectivePermissions(caller))).has(ADAPTERS_PERMISSION);

  /**
   * Resolves for the owner of the connection, or for a caller with zelkova:adapters.
   * Otherwise access management writes an `access.denied` entry and throws `permission_denied`.
   */
  const requireOwnerOrAdmin = async (caller: Caller, row: ConnectionRow, attempt: string): Promise<void> => {
    if (row.owner_id !== null && row.owner_id === caller.accountId) return;
    await access.scope(() => access.require(caller, [ADAPTERS_PERMISSION], { attempt }));
  };

  /**
   * Checks an upload code for the connection. With `consume`, it marks the code used first,
   * so a second use fails also after an error.
   * @returns the account that created the code.
   * @throws {ZelkovaError} `unauthenticated` for a code that is unknown, used, expired, of a
   *   different connection, or of a creator that lost the right.
   */
  const checkCode = async (code: string, name: string, consume: boolean): Promise<AccountId> => {
    if (typeof code !== 'string' || !code.startsWith(UPLOAD_CODE_PREFIX)) badCode();
    const hash = createHash('sha256').update(code, 'utf8').digest();
    const now = clock.now();
    const row = consume
      ? await store.db
          .updateTable('browser_upload_codes')
          .set({ used_at: now })
          .where('code_hash', '=', hash)
          .where('used_at', 'is', null)
          .returning(['connection', 'created_by', 'expires_at', 'used_at'])
          .executeTakeFirst()
      : await store.db
          .selectFrom('browser_upload_codes')
          .select(['connection', 'created_by', 'expires_at', 'used_at'])
          .where('code_hash', '=', hash)
          .where('used_at', 'is', null)
          .executeTakeFirst();
    if (row === undefined || row.connection !== name || row.expires_at.getTime() <= now.getTime()) badCode();
    const creator = row.created_by as AccountId;
    const account = await store.db.selectFrom('accounts').select(['kind', 'status']).where('id', '=', creator).executeTakeFirst();
    if (account?.status !== 'active') badCode();
    const connection = await rowOf(name);
    if (connection.owner_id === creator) return creator;
    // The right of an administrator comes from the system role, which a session caller holds.
    if (await holdsAdapters({ accountId: creator, accountKind: account.kind, via: { kind: 'session' } })) return creator;
    return badCode();
  };

  /** Makes a used upload code valid again, after an upload that got no lease or no worker. */
  const restoreCode = async (code: string): Promise<void> => {
    const hash = createHash('sha256').update(code, 'utf8').digest();
    await store.db.updateTable('browser_upload_codes').set({ used_at: null }).where('code_hash', '=', hash).execute();
  };

  /**
   * The check of an uploaded session: a context lease with the purpose `check`, then the
   * session check of the adapter on the worker.
   * @returns the state after the filter of the allowed origins.
   * @throws {ZelkovaError} `invalid_input` when the check fails; `source_unavailable`
   *   with `context_limit` or `connection_failed` when no lease or no worker is free.
   */
  const checkUpload = async (name: string, state: StorageState, actor: AccountId): Promise<StorageState> => {
    if (!declared.has(name)) {
      throw new ZelkovaError('invalid_input', 'The code no longer declares the browser connection, so no session check exists.', {
        connection: name,
        reason: 'not_in_use',
      });
    }
    const driver = drivers.get(name);
    if (driver === undefined) {
      throw new ZelkovaError('source_unavailable', 'The browser connection has no browser worker.', { connection: name, reason: 'connection_failed' });
    }
    // The upload does not wait for an open login view (#632). The command gets 503 and can send again.
    const lease = await leases.acquire(name, 'check', new AbortController().signal, { accountId: actor }, { failOnView: true });
    try {
      const checked = await driver.check(state);
      if (checked === null) {
        throw new ZelkovaError('invalid_input', 'The session did not pass the session check of the connection. Log in again.', {
          connection: name,
          reason: 'session_check_failed',
        });
      }
      return checked;
    } finally {
      // A lease that does not release ends at browser.leaseTtl.
      await lease.release().catch(() => {});
    }
  };

  /**
   * Saves a session from a person: no version check, the version grows by 1, and the
   * status becomes `active`. The same transaction answers each open re-login wait of the
   * connection. After the commit, the runtime wakes their runs.
   */
  const saveFromPerson = async (
    name: string,
    state: StorageState,
    actor: AccountId,
    via: 'cli' | 'login-view' | 'session-file' | 'test',
  ): Promise<ConnectionRow> => {
    // Access management reads outside the transaction, so this read comes before it.
    const admin = via !== 'test' && (await holdsAdapters({ accountId: actor, accountKind: 'person', via: { kind: 'session' } }));
    const saved = await store.transaction(async (tx) => {
      const row = await rowOf(name, tx);
      // The right can go between the start of a login and its save, for example at a change
      // of the owner during an open login view. The lock on the row makes the owner check exact (#817).
      if (via !== 'test' && row.owner_id !== actor && !admin) {
        throw new ZelkovaError('permission_denied', 'Only the owner of the browser connection or an administrator can save its session.', {
          connection: name,
          reason: 'not_owner',
        });
      }
      const filtered = filterStorageState(state, row.origins);
      const now = clock.now();
      await tx
        .updateTable('browser_connections')
        .set({
          session_enc: await store.crypto.encrypt(filtered, encContext(name)),
          session_version: sql<number>`session_version + 1` as unknown as number,
          status: 'active',
          expired_at: null,
          session_updated_at: now,
          session_updated_by: actor,
          session_login_by: actor,
          session_login_version: sql<number>`session_version + 1` as unknown as number,
          updated_at: now,
        })
        .where('name', '=', name)
        .execute();
      await relogins?.answer(name, actor, tx);
      await audit(tx, actor, 'browser.session-saved', name, { via });
      return rowOf(name, tx);
    });
    // The session and the answers are saved. If the wake fails, sweeper task 3 wakes the runs later.
    await relogins?.wake(name).catch(() => {
      writeLine(out, 'browser', 'warn', 'The browser module did not wake the runs after a login. The sweeper wakes them later.', { connection: name });
    });
    return saved;
  };

  /**
   * The rule of a re-login wait. The lock `for share` makes a save of a session wait
   * for the insert of the wait. The save then answers the new wait too.
   */
  const reloginRule = async (name: string, sessionVersion: number | null, tx: Transaction): Promise<AnswerRule | 'retry' | null> => {
    if (!declared.has(name)) return null;
    const row = await tx
      .selectFrom('browser_connections')
      .select(['owner_id', 'session_version'])
      .where('name', '=', name)
      .forShare()
      .executeTakeFirst();
    if (row === undefined) return null;
    // A person saved a session after the failed check, so the next attempt can use it.
    if (sessionVersion !== null && Number(row.session_version) > sessionVersion) return 'retry';
    const owner =
      row.owner_id === null
        ? undefined
        : await tx.selectFrom('accounts').select('status').where('id', '=', row.owner_id).executeTakeFirst();
    if (owner?.status === 'active') return { account: row.owner_id as AccountId, humanOnly: true };
    // No owner, or a suspended owner: the administrators get the wait.
    return { permission: ADAPTERS_PERMISSION, humanOnly: true };
  };

  /**
   * The changes of `setOwner` and `setCheck`, in one transaction. A PATCH with both
   * fields changes both or neither.
   */
  const patch = async (
    caller: Caller,
    name: string,
    changes: { owner?: AccountId | null; check?: { cron: string; timezone?: string } | null },
  ): Promise<BrowserConnection> => {
    if (caller.via.kind !== 'session') sessionRequired();
    await rowOf(name);
    await access.scope(() => access.require(caller, [ADAPTERS_PERMISSION], { attempt: `browser-connection:${name}` }));
    const row = await store.transaction(async (tx) => {
      const current = await rowOf(name, tx);
      const now = clock.now();
      let owner = current.owner_id as AccountId | null;
      if (changes.owner !== undefined) {
        owner = changes.owner;
        if (owner !== null) {
          const account = await tx.selectFrom('accounts').select(['kind', 'status']).where('id', '=', owner).executeTakeFirst();
          if (account?.kind !== 'person' || account.status !== 'active') {
            throw new ZelkovaError('invalid_input', 'The owner of a browser connection must be an active person.', { field: 'owner' });
          }
        }
        // The session is the login of the old owner, so a different owner does not get it (#817).
        const sessionDeleted = owner !== current.owner_id && current.has_session;
        await tx
          .updateTable('browser_connections')
          .set({
            owner_id: owner,
            updated_at: now,
            ...(sessionDeleted
              ? {
                  session_enc: null,
                  session_version: sql<number>`session_version + 1` as unknown as number,
                  status: 'needs-login' as const,
                  expired_at: null,
                  session_updated_at: now,
                  session_updated_by: caller.accountId,
                  session_login_by: null,
                  session_login_version: null,
                }
              : {}),
          })
          .where('name', '=', name)
          .execute();
        await audit(tx, caller.accountId, 'browser.set-owner', name, { owner: owner ?? 'none', sessionDeleted });
      }
      if (changes.check !== undefined) {
        const check = changes.check;
        if (check !== null) {
          if (owner === null) {
            throw new ZelkovaError('invalid_input', 'A browser connection with no owner cannot have a check setting.', {
              field: 'check',
              reason: 'no_owner',
            });
          }
          if (typeof check.cron !== 'string' || (check.timezone !== undefined && typeof check.timezone !== 'string')) {
            throw new ZelkovaError('invalid_input', 'The check setting needs a cron expression and an optional time zone.', { field: 'check' });
          }
          try {
            checkCron(check.cron, check.timezone ?? 'UTC', now.getTime());
          } catch (error) {
            if (!(error instanceof ZelkovaError)) throw error;
            const field = String(error.details?.['field'] ?? 'when.cron').replace(/^when\./, 'check.');
            throw new ZelkovaError(error.code, error.message, { ...error.details, field }, { cause: error });
          }
        }
        await tx
          .updateTable('browser_connections')
          .set({ check_cron: check?.cron ?? null, check_timezone: check === null ? null : (check.timezone ?? 'UTC'), updated_at: now })
          .where('name', '=', name)
          .execute();
        await audit(tx, caller.accountId, 'browser.set-check', name, check === null ? { cron: 'none' } : { cron: check.cron, timezone: check.timezone ?? 'UTC' });
      }
      await syncSchedule(tx, await rowOf(name, tx));
      // Read the row again: the change of the record can turn a paused check on.
      return rowOf(name, tx);
    });
    return viewOf(row);
  };

  /** The form check of an uploaded state. */
  const parseState = (state: unknown): StorageState => {
    const parsed = storageStateSchema.safeParse(state);
    if (!parsed.success) {
      // The issues can quote a cookie value, so the error holds only the paths.
      throw new ZelkovaError('invalid_input', 'The session is not a Playwright storageState.', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String) })),
      });
    }
    return parsed.data as StorageState;
  };

  const connections: BrowserConnections = {
    async list(caller) {
      let query = selectRow(store.db).orderBy('name');
      if (!(await holdsAdapters(caller))) query = query.where('owner_id', '=', caller.accountId);
      return (await query.execute()).map(viewOf);
    },

    async get(who, name) {
      if ('uploadCode' in who) {
        await checkCode(who.uploadCode, name, false);
        return viewOf(await rowOf(name));
      }
      const row = await rowOf(name);
      await requireOwnerOrAdmin(who, row, `browser-connection:${name}`);
      return viewOf(row);
    },

    setOwner: (caller, name, owner) => patch(caller, name, { owner }),

    setCheck: (caller, name, check) => patch(caller, name, { check }),

    update: patch,

    async logOut(caller, name) {
      if (caller.via.kind !== 'session') sessionRequired();
      await requireOwnerOrAdmin(caller, await rowOf(name), `browser-connection:${name}`);
      await store.transaction(async (tx) => {
        await rowOf(name, tx);
        const now = clock.now();
        await tx
          .updateTable('browser_connections')
          .set({
            session_enc: null,
            session_version: sql<number>`session_version + 1` as unknown as number,
            status: 'needs-login',
            expired_at: null,
            session_updated_at: now,
            session_updated_by: caller.accountId,
            session_login_by: null,
            session_login_version: null,
            updated_at: now,
          })
          .where('name', '=', name)
          .execute();
        await audit(tx, caller.accountId, 'browser.log-out', name);
      });
    },

    async createUploadCode(caller, name) {
      if (caller.via.kind !== 'session') sessionRequired();
      await requireOwnerOrAdmin(caller, await rowOf(name), `browser-connection:${name}`);
      const code = `${UPLOAD_CODE_PREFIX}${randomBytes(32).toString('base64url')}`;
      const now = clock.now();
      const expiresAt = new Date(now.getTime() + UPLOAD_CODE_TTL_MS);
      await store.transaction(async (tx) => {
        await tx
          .insertInto('browser_upload_codes')
          .values({
            code_hash: createHash('sha256').update(code, 'utf8').digest(),
            connection: name,
            created_by: caller.accountId,
            expires_at: expiresAt,
            used_at: null,
            purge_after: new Date(expiresAt.getTime() + UPLOAD_CODE_PURGE_MS),
          })
          .execute();
        await audit(tx, caller.accountId, 'upload-code.create', name, { expiresAt: expiresAt.toISOString() });
      });
      return { code, expiresAt: expiresAt.toISOString() };
    },

    async upload(who, name, state) {
      let actor: AccountId;
      let code: string | null = null;
      if ('uploadCode' in who) {
        code = who.uploadCode;
        // The code is used before anything else, so a second request cannot use it.
        actor = await checkCode(code, name, true);
      } else {
        if (who.via.kind !== 'session') sessionRequired();
        await requireOwnerOrAdmin(who, await rowOf(name), `browser-connection:${name}`);
        actor = who.accountId;
      }
      const checked = await checkUpload(name, parseState(state), actor).catch(async (error: unknown) => {
        // With no lease or no worker, the code stays valid, so the command can send again.
        if (code !== null && error instanceof ZelkovaError && error.code === 'source_unavailable') await restoreCode(code);
        throw error;
      });
      return viewOf(await saveFromPerson(name, checked, actor, 'cli'));
    },

    async createSessionFileKey(caller, name) {
      if (caller.via.kind !== 'session') sessionRequired();
      await requireOwnerOrAdmin(caller, await rowOf(name), `browser-connection:${name}`);
      const { publicKey, privateKey } = createSessionFileKeys();
      // The code of a session file is its public key. Nobody sends it as an upload code:
      // `checkCode` hashes only a text with the prefix zbu_.
      const hash = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest();
      const expiresAt = new Date(clock.now().getTime() + SESSION_FILE_TTL_MS);
      await store.transaction(async (tx) => {
        await tx
          .insertInto('browser_upload_codes')
          .values({
            code_hash: hash,
            connection: name,
            created_by: caller.accountId,
            expires_at: expiresAt,
            used_at: null,
            purge_after: new Date(expiresAt.getTime() + UPLOAD_CODE_PURGE_MS),
          })
          .execute();
        await tx
          .insertInto('browser_upload_keys')
          .values({ code_hash: hash, private_key_enc: await store.crypto.encrypt(privateKey, keyContext(hash)), purge_after: expiresAt })
          .execute();
        await audit(tx, caller.accountId, 'session-file-key.create', name, { expiresAt: expiresAt.toISOString() });
      });
      return { publicKey, expiresAt: expiresAt.toISOString() };
    },

    async uploadSessionFile(caller, name, file) {
      if (caller.via.kind !== 'session') sessionRequired();
      await requireOwnerOrAdmin(caller, await rowOf(name), `browser-connection:${name}`);
      const parsed = sessionFileSchema.safeParse(file);
      if (!parsed.success) badFile();
      const hash = createHash('sha256').update(Buffer.from(parsed.data.publicKey, 'base64url')).digest();
      const now = clock.now();
      // The key is used before anything else, so a second upload of the file fails.
      const used = await store.db
        .updateTable('browser_upload_codes')
        .set({ used_at: now })
        .where('code_hash', '=', hash)
        .where('connection', '=', name)
        .where('used_at', 'is', null)
        .where('expires_at', '>', now)
        .returning('code_hash')
        .executeTakeFirst();
      if (used === undefined) badFile();
      // After each end but a missing lease or worker, the instance deletes the key.
      let keep = false;
      try {
        const row = await store.db.selectFrom('browser_upload_keys').select('private_key_enc').where('code_hash', '=', hash).executeTakeFirst();
        if (row === undefined) badFile();
        const privateKey = await store.crypto.decrypt<string>(Buffer.from(row.private_key_enc), keyContext(hash));
        let state: unknown;
        try {
          state = openSessionFile(parsed.data as SessionFile, privateKey, name);
        } catch {
          badFile();
        }
        const checked = await checkUpload(name, parseState(state), caller.accountId).catch(async (error: unknown) => {
          // With no lease or no worker, the key and the code stay valid, so the person can upload again.
          if (error instanceof ZelkovaError && error.code === 'source_unavailable') {
            keep = true;
            await store.db.updateTable('browser_upload_codes').set({ used_at: null }).where('code_hash', '=', hash).execute();
          }
          throw error;
        });
        return viewOf(await saveFromPerson(name, checked, caller.accountId, 'session-file'));
      } finally {
        if (!keep) await store.db.deleteFrom('browser_upload_keys').where('code_hash', '=', hash).execute();
      }
    },

    async openLoginView(caller, name, viewport, signal = new AbortController().signal, signedIn = async () => true) {
      if (caller.via.kind !== 'session') sessionRequired();
      await requireOwnerOrAdmin(caller, await rowOf(name), `browser-connection:${name}`);
      const driver = drivers.get(name);
      if (!declared.has(name) || driver === undefined) {
        throw new ZelkovaError('source_unavailable', 'This instance has no browser adapter for the connection.', { reason: 'connection_failed', connection: name });
      }
      const actor = caller.accountId;
      const size = loginViewport(viewport);
      // A new view of the same person replaces the old one, for example after a reload of
      // the page. The old view can still open, so the new one waits a short time for it.
      const deadline = clock.now().getTime() + OWN_VIEW_WAIT_MS;
      let lease: BrowserLease;
      for (;;) {
        try {
          lease = await leases.acquire(name, 'login-view', signal, { accountId: actor });
          break;
        } catch (error) {
          if (!(error instanceof ZelkovaError) || error.details?.['reason'] !== 'busy') throw error;
          const holder = error.details['accountId'];
          if (holder === actor && clock.now().getTime() < deadline) {
            const own = [...views].filter(([, open]) => open.name === name && open.actor === actor);
            await Promise.allSettled(own.map(([view]) => view.close()));
            await clock.sleep(OWN_VIEW_RETRY_MS, signal);
            continue;
          }
          const account =
            typeof holder === 'string' ? await store.db.selectFrom('accounts').select('display_name').where('id', '=', holder).executeTakeFirst() : undefined;
          throw new ZelkovaError('conflict', 'A different person has the login view of this connection open.', {
            reason: 'busy',
            connection: name,
            by: account?.display_name ?? 'an unknown person',
          });
        }
      }
      const entry = (meta: Record<string, string>) => store.transaction((tx) => audit(tx, actor, 'browser.login-view', name, meta));
      let view: LoginView | null = null;
      let finished: Promise<void> | null = null;
      // The end runs once: the view ends itself, and an error before the view also ends it.
      const finish = (result: LoginViewResult): Promise<void> =>
        (finished ??= (async () => {
          if (view !== null) views.delete(view);
          try {
            await entry({ event: 'end', result });
          } finally {
            await lease.release();
          }
        })());
      try {
        await entry({ event: 'start' });
        // Only the person of the last login gets the stored session. Each other person
        // starts with an empty context, so the view never shows the account of a different person (#816).
        const stored = await store.db
          .selectFrom('browser_connections')
          .select('session_enc')
          .where('name', '=', name)
          .where('session_login_by', '=', actor)
          .whereRef('session_login_version', '=', 'session_version')
          .executeTakeFirst();
        const state = stored?.session_enc == null ? null : await store.crypto.decrypt<StorageState>(stored.session_enc, encContext(name));
        const page = await driver.openLoginView(state, size);
        view = await startLoginView({
          page,
          viewport: size,
          timeoutMs: settings.loginViewTimeoutMs,
          // The right can go while the view is open (#822). A suspended owner keeps the owner
          // column, so the account status has its own check.
          allowed: async () => {
            if (!(await signedIn())) return false;
            const account = await store.db.selectFrom('accounts').select('status').where('id', '=', actor).executeTakeFirst();
            if (account?.status !== 'active') return false;
            return (await rowOf(name)).owner_id === actor || holdsAdapters(caller);
          },
          save: async (state) => {
            await saveFromPerson(name, state, actor, 'login-view');
          },
          finish,
          connection: name,
          clock,
          out,
        });
      } catch (error) {
        await finish('error').catch(() => {});
        throw error;
      }
      views.set(view, { name, actor });
      return view;
    },
  };

  const sessions: BrowserSessions = {
    async lease(name, signal) {
      const caller = currentOperationCaller();
      if (!declared.has(name)) notFound(name);
      await access.scope(() => access.require(caller, [connectionPermission(name)], { attempt: `connection:${name}` }));
      return leases.acquire(name, 'operation', signal);
    },

    async read(name) {
      const row = await store.db
        .selectFrom('browser_connections')
        .select(['session_enc', 'session_version'])
        .where('name', '=', name)
        .executeTakeFirst();
      if (row === undefined) notFound(name);
      const version = Number(row.session_version);
      if (row.session_enc === null) return { state: null, version };
      return { state: await store.crypto.decrypt<StorageState>(row.session_enc, encContext(name)), version };
    },

    async write(name, state, version) {
      const row = await rowOf(name);
      const updated = await store.db
        .updateTable('browser_connections')
        .set({
          session_enc: await store.crypto.encrypt(filterStorageState(state, row.origins), encContext(name)),
          session_version: sql<number>`session_version + 1` as unknown as number,
          session_updated_at: clock.now(),
          session_updated_by: null,
          // The write-back keeps the person of the login. After a write of an older release, the versions differ and stay different.
          session_login_version: sql<number>`case when session_login_version = session_version then session_version + 1 else session_login_version end` as unknown as number,
          updated_at: clock.now(),
        })
        .where('name', '=', name)
        .where('session_version', '=', String(version))
        .returning('session_version')
        .executeTakeFirst();
      if (updated === undefined) {
        // The adapter keeps the stored session, and the result of its operation stands.
        logger.write({ kind: 'conflict', outcome: 'error', errorCode: 'conflict', meta: { connection: name } });
        throw new ZelkovaError('conflict', 'A newer session of the browser connection exists. The stored session stays.', { connection: name });
      }
      return { version: Number(updated.session_version) };
    },

    async markExpired(name, version) {
      const now = clock.now();
      const changed = await store.db
        .updateTable('browser_connections')
        .set({ status: 'expired', expired_at: now, updated_at: now })
        .where('name', '=', name)
        .where('status', '=', 'active')
        .where('session_version', '=', String(version))
        .returning(['owner_id', 'expired_at'])
        .executeTakeFirst();
      // Only the change from active to expired sends the re-login notice, so more runs that
      // fail on the same expired session send no more notices. The key holds the time of the
      // expiry, so a second call for the same expiry adds nothing.
      if (changed?.owner_id == null || changed.expired_at === null || notify === null) return;
      const notice = {
        text: `Log in to ${name} again.`,
        url: loginViewUrl(publicUrl, name),
        key: `relogin:${name}:${changed.expired_at.toISOString()}`,
      };
      // A lost notice does not stop the run. The console Inbox still shows the wait.
      await notify(changed.owner_id as AccountId, notice).catch((error: unknown) => {
        writeLine(out, 'browser', 'warn', 'The browser module did not send the re-login notice.', { connection: name, error: (error as Error).message });
      });
    },

    async markActive(name, version) {
      await store.db
        .updateTable('browser_connections')
        .set({ status: 'active', expired_at: null, updated_at: clock.now() })
        .where('name', '=', name)
        .where('status', '=', 'expired')
        .where('session_version', '=', String(version))
        .execute();
    },
  };

  /**
   * The step `check` of `zelkova.browser.check-session`. A failed check marks the
   * connection `expired` and fails with `credential_rejected`, so the run opens a re-login
   * wait. An error of the driver leaves the status as it is, and the step retries.
   */
  const checkSession: CheckSessionStep = async (name, signal, runId) => {
    const driver = drivers.get(name);
    if (!declared.has(name) || driver === undefined) notFound(name);
    const lease = await leases.acquire(name, 'check', signal, { runId });
    try {
      const { state, version } = await sessions.read(name);
      // With no session, the check fails with no context, as for an operation.
      const checked = state === null ? null : await driver.check(state).catch((error: unknown) => Promise.reject(toZelkovaError(error)));
      const now = clock.now();
      await store.db
        .updateTable('browser_connections')
        .set({ last_check_at: now, last_check_ok: checked !== null, updated_at: now })
        .where('name', '=', name)
        .execute();
      if (checked === null) {
        await sessions.markExpired(name, version);
        throw new ZelkovaError('source_unavailable', `The session check of ${name} failed.`, {
          reason: 'credential_rejected',
          connection: name,
          sessionVersion: version,
        });
      }
      let written: number;
      try {
        written = (await sessions.write(name, checked, version)).version;
      } catch (error) {
        // A run or a login saved a newer session first. That session stays, and so does its status.
        if (error instanceof ZelkovaError && error.code === 'conflict') return { connection: name, ok: true };
        throw error;
      }
      await sessions.markActive(name, written);
      return { connection: name, ok: true };
    } finally {
      await lease.release();
    }
  };

  return {
    connections,
    sessions,
    // A defect in an adapter must not read or change the session of a different connection (#824).
    sessionsFor(connection) {
      const own = (name: string): string => {
        if (name !== connection) throw new ZelkovaError('internal', 'A browser adapter can use only its own connection.', { connection });
        return name;
      };
      return {
        lease: async (name, signal) => sessions.lease(own(name), signal),
        read: async (name) => sessions.read(own(name)),
        write: async (name, state, version) => sessions.write(own(name), state, version),
        markExpired: async (name, version) => sessions.markExpired(own(name), version),
        markActive: async (name, version) => sessions.markActive(own(name), version),
      };
    },
    store: browserContribution,

    async start() {
      const names = [...declared.keys()];
      await store.transaction(async (tx) => {
        const now = clock.now();
        for (const d of declared.values()) {
          await tx
            .insertInto('browser_connections')
            .values({ name: d.name, adapter: d.adapter, origins: d.origins, login_url: d.loginUrl, status: 'needs-login', updated_at: now })
            .onConflict((conflict) =>
              conflict.column('name').doUpdateSet({ adapter: d.adapter, origins: d.origins, login_url: d.loginUrl, in_use: true, updated_at: now }),
            )
            .execute();
        }
        let stale = tx.updateTable('browser_connections').set({ in_use: false, updated_at: now }).where('in_use', '=', true);
        if (names.length > 0) stale = stale.where('name', 'not in', names);
        await stale.execute();
      });
      await leases.start();
    },

    reloginRule,

    useRelogins(runtime) {
      relogins = runtime;
      runtime.setRuleSource(reloginRule);
    },

    useNotices(chat) {
      notify = chat;
    },

    async useSchedules(managed) {
      schedules = managed;
      await store.transaction(async (tx) => {
        const rows = await tx
          .selectFrom('browser_connections')
          .select(['name', 'owner_id', 'check_cron', 'check_timezone', 'in_use'])
          .orderBy('name')
          .execute();
        for (const row of rows) await syncSchedule(tx, row);
      });
    },

    checkSession,

    async acquire(name, purpose, signal, holder) {
      if (!declared.has(name)) notFound(name);
      return leases.acquire(name, purpose, signal, holder);
    },

    async close() {
      await Promise.allSettled([...views.keys()].map((view) => view.close()));
      await leases.close();
    },

    drivers,

    async saveSession(name, state, actor) {
      await saveFromPerson(name, state, actor, 'test');
    },

    async syncCheck(name, tx) {
      await syncSchedule(tx, await rowOf(name, tx));
    },
  };
}
