import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { build } from 'vite';
import { z } from 'zod';

import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type { ConfigurableModel, ModelConfig, ModelResponse } from '@zelkovajs/adapter-kit/contracts';

import { putSecret } from '../../support/secrets.js';
import { ZelkovaError, createIdGenerator, systemClock } from '../../../src/contracts/index.js';
import type { AccountId, RunId, WaitId } from '../../../src/contracts/index.js';
import { accessContribution, createAccess, defineRoles } from '../../../src/access/index.js';
import { browserContribution, createBrowser } from '../../../src/browser/index.js';
import type { BrowserDeclaration, RunningBrowser } from '../../../src/browser/index.js';
import { DataContext, Operation, createData, defineAdapters, defineContexts } from '../../../src/data/index.js';
import { createTools, defineTools, fromOperation } from '../../../src/tools/index.js';
import type { ConnectionBinding, RunningAccess } from '../../../src/access/index.js';
import { createIdentity, identityContribution } from '../../../src/identity/index.js';
import type { IdentityModule } from '../../../src/identity/index.js';
import { createLlm, llmContribution } from '../../../src/llm/index.js';
import type { RunningLlm } from '../../../src/llm/index.js';
import { createLogger, loggerContribution } from '../../../src/logger/index.js';
import type { RunningLogger } from '../../../src/logger/index.js';
import { createRuntime, defineWorkflows, runHooks, runStarters, runtimeContribution, stepEncContext } from '../../../src/runtime/index.js';
import type { QueuedRun, RunningRuntime } from '../../../src/runtime/index.js';
import { createWaitStore } from '../../../src/runtime/waits.js';
import { reloginQuestion, loginViewUrl } from '../../../src/runtime/relogins.js';
import { createScheduler, schedulerContribution } from '../../../src/scheduler/index.js';
import type { RunningScheduler } from '../../../src/scheduler/index.js';
import { createServer } from '../../../src/server/index.js';
import type { RunningServer } from '../../../src/server/index.js';
import { envMasterKeyProvider, migrate, openSystemStore } from '../../../src/store/index.js';
import type { Database, OpenSystemStore, StoreOptions } from '../../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
// The testing module starts no web server. So this file starts the modules on PGlite
// with the helpers of the store and runtime tests, and the web server on a real local port.
import { testExecutor } from '../../runtime/support/harness.js';
import type { TestExecutor } from '../../runtime/support/harness.js';
import { Payroll, WeeklyDigest } from '../../server/support/harness.js';
import { newPglite, pgliteConnection } from '../../../src/testing/pglite.js';
import { noCrypto } from '../../store/support/harness.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, startFakeOidcProvider } from '../../identity/support/oidc.js';
import type { FakeOidcProvider } from '../../identity/support/oidc.js';
import { testClientMetadataTransport } from '../../../src/testing/oauth.js';
import type { ClientMetadataDocument } from '../../../src/testing/oauth.js';
import { APPROVE_PERMISSION, MonthlySalesReport, TeamDigest } from './workflows.js';

export const PASSWORD = 'correct horse battery';

export { APPROVE_PERMISSION } from './workflows.js';

/** A wait that a test opens on a running run. */
export interface TestWait {
  question: string;
  /** The JSON Schema of the answer. */
  answerSchema: object;
  /** The holders of this permission may answer, except the starter. */
  permission?: string;
}

/** The `console.title` of the instance. It holds `<` and `&`, so that the tests also check the escape. */
export const CONSOLE_TITLE = 'km-console <&>';

/** The `console.links` of the instance: a path on its origin and an `https` URL. */
export const CONSOLE_LINKS = [
  { label: 'Services', href: '/services/' },
  { label: 'Handbook', href: 'https://handbook.example.com/zelkova' },
] as const;

/** The redirect URI of the OAuth clients. A route of the browser answers it, because no server listens there. */
export const OAUTH_REDIRECT_URI = 'http://127.0.0.1:43117/callback';

/**
 * The OAuth clients of the instance. Better Auth skips the consent page for a client
 * that has a consent, so each test uses its own client. The name of `hostile` holds
 * HTML, and its document names a logo on a different host.
 */
export const OAUTH_CLIENTS = {
  allow: 'https://clients.zelkova.test/allow.json',
  deny: 'https://clients.zelkova.test/deny.json',
  hostile: 'https://clients.zelkova.test/hostile.json',
  /** A client that the My account tests revoke. */
  revoke: 'https://clients.zelkova.test/revoke.json',
  /** A client of Alice. Bob must not see its grant on My account. */
  listed: 'https://clients.zelkova.test/listed.json',
  /** A client with the hostile name, for the list of grants on My account. */
  named: 'https://clients.zelkova.test/named.json',
} as const;

const OAUTH_NAMES: Record<keyof typeof OAUTH_CLIENTS, string> = {
  allow: 'Allow test client',
  deny: 'Deny test client',
  hostile: '<img src=x onerror="alert(1)">Hostile client',
  revoke: 'Revoke test client',
  listed: 'Listed test client',
  named: '<img src=x onerror="alert(1)">Hostile client',
};

const OAUTH_DOCUMENTS: ClientMetadataDocument[] = (Object.keys(OAUTH_CLIENTS) as (keyof typeof OAUTH_CLIENTS)[]).map((key) => ({
  client_id: OAUTH_CLIENTS[key],
  client_name: OAUTH_NAMES[key],
  ...(key === 'hostile' || key === 'named' ? { logo_uri: 'https://evil.example/logo.png', client_uri: 'https://evil.example/' } : {}),
  redirect_uris: ['http://127.0.0.1/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
}));

/**
 * The browser connections of the instance, for the Connections page. No browser adapter
 * runs, so the tests set each status through the browser module. A fake driver passes
 * the session check of each upload.
 */
export const BROWSER_CONNECTIONS: BrowserDeclaration[] = [
  { name: 'crm-web', adapter: 'crm-site', origins: ['https://crm.example.test'], loginUrl: 'https://crm.example.test/', maxContexts: 1 },
  { name: 'portal', adapter: 'portal-site', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login', maxContexts: 1 },
];

/** A model adapter that opens. The tests call no model. */
@ModelAdapterKind({ kind: 'anthropic' })
class OpenModel {
  declare static configure: ConfigurableModel<ModelConfig>['configure'];
  readonly capabilities = { tools: true, structuredOutput: true, contextTokens: 1_000 };
  constructor(readonly config: ModelConfig) {}
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async complete(): Promise<ModelResponse> {
    throw new Error('The console tests call no model.');
  }
}

/** A model adapter that does not open, so its model is unavailable. */
@ModelAdapterKind({ kind: 'openai' })
class DownModel extends OpenModel {
  override async open(): Promise<void> {
    throw new ZelkovaError('source_unavailable', 'The vendor does not answer.');
  }
}

/**
 * The models of the instance, for the Adapters page and the Models page. `default` has a
 * price and opens. `fast` does not open. No administrator allowed either model yet.
 */
const MODELS = {
  default: OpenModel.configure({ price: { inputPerMTok: 3, outputPerMTok: 15 } }),
  fast: DownModel.configure({}),
};

/** A data context that only the model `default` may read, for the Data contexts page. */
@DataContext('crm', { restricted: { models: ['default'] } })
class CrmContext {
  @Operation({ input: z.object({ email: z.string() }), permissions: ['crm:read'] })
  async customerByEmail(input: { email: string }) {
    return { email: input.email };
  }
}

/** A data context without a restriction. A failed source gives a partial result. */
@DataContext('archive')
class ArchiveContext {
  @Operation({ input: z.object({}), permissions: ['archive:read'], onSourceFailure: 'partial' })
  async files() {
    return [];
  }
}

// The directory of the console app: its `index.html` and its `vite.config.ts`.
const consoleDir = fileURLToPath(new URL('../../../console/', import.meta.url));

export interface Person {
  id: AccountId;
  email: string;
  displayName: string;
  /** The token of the invitation. The person accepts it on the page `/invite/<token>`. */
  inviteToken: string;
}

/** The value of the CRM password in the secret store when the instance starts. */
export const CRM_PASSWORD = 'crm-password-1';

export interface Instance {
  /** The public URL, for example `http://localhost:41234`. */
  url: string;
  pg: PGlite;
  /**
   * The fake secret store. A reference is a key of its map, for example `vault/connection.crm-db`.
   * An instance with the `database` store does not use it.
   */
  secretStore: FakeSecretStore;
  /** Runs an operation of the adapter `crm-db` as Alice, and returns the credential that its open instance uses. */
  crmCredential(): Promise<string | null>;
  identity: IdentityModule;
  server: RunningServer;
  /** The fake sign-in of each chat service of `identity.linkProviders`. */
  oidc: FakeOidcProvider;
  executor: TestExecutor;
  /** The browser module with `BROWSER_CONNECTIONS`. */
  browser: RunningBrowser;
  /** The scheduler. Its tick comes once an hour, so no tick fires during the tests. */
  scheduler: RunningScheduler;
  /** The owner Alice, with the role `reporter`. She accepted her invitation. */
  alice: Person;
  /** The member Bob, with the roles `reporter` and `approver`. He accepted his invitation. */
  bob: Person;
  /** Accepts the invitation of a person through the API, so that the person can sign in with `PASSWORD`. */
  activate(person: Person): Promise<void>;
  /** Signs a person in through the API, and returns the cookie of the session. */
  sessionCookie(person: Person): Promise<string>;
  /** The queued run in the test executor. */
  queued(id: RunId | string): QueuedRun;
  /** Moves a queued run to `running`. */
  start(id: RunId | string): Promise<void>;
  /** Moves a running run to `succeeded` with the result. */
  succeed(id: RunId | string, result: unknown): Promise<void>;
  /** Opens a wait on a running run. The run moves to `waiting`. Returns the ID of the wait. */
  openWait(id: RunId | string, wait: TestWait): Promise<WaitId>;
  /** Opens a re-login wait of the connection on a running run, with the rule of the browser module. */
  openRelogin(id: RunId | string, connection: string): Promise<WaitId>;
  /**
   * Does what the workflow does when it wakes after an answer: closes the wait, and
   * moves the run from `waiting` back to `running`.
   */
  resume(id: RunId | string, waitId: WaitId): Promise<void>;
  /**
   * Encrypts the result of one attempt as the wrapper saves it, for a test step in
   * `executor.engineSteps`. Returns the value of `ok` of the attempt.
   */
  stepResult(id: RunId | string, engineName: string, value: unknown): Promise<string>;
  close(): Promise<void>;
}

/** Builds the console with Vite into a new directory, and returns the directory. */
export async function buildConsole(): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), 'zelkova-console-build-'));
  try {
    await build({
      configFile: join(consoleDir, 'vite.config.ts'),
      root: consoleDir,
      mode: 'production',
      logLevel: 'error',
      build: { outDir, emptyOutDir: true },
    });
  } catch (error) {
    // A failed build must not leave its directory behind.
    await rm(outDir, { recursive: true, force: true });
    throw error;
  }
  return outDir;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Starts an instance for the browser tests: a migrated embedded database, the store,
 * the logger, identity, access management, the runtime with a test executor, and the
 * web server with the console files in `consoleRoot`. The test executor runs nothing
 * by itself. A test moves each run with `start` and `succeed`.
 *
 * `identity.requireMfaForAdmins` is off unless `options` turns it on. The option
 * `secretStore: 'database'` gives the `database` secret store in place of the fake store.
 * The instance then puts each value of the start in that store.
 */
export async function startInstance(consoleRoot: string, options: { requireMfaForAdmins?: boolean; secretStore?: 'database' } = {}): Promise<Instance> {
  const port = await freePort();
  const url = `http://localhost:${port}`;

  const pg = await newPglite();
  // Two connections for the Adapters page and the Secrets page. The secret of `files` does not exist, so it is unavailable.
  const bindings: ConnectionBinding[] = [
    {
      adapter: 'crm-db',
      kind: 'postgres',
      secret: 'connection.crm-db',
      open: async (credential) => ({
        credential,
        grants: async () => [
          { name: 'public.accounts', rights: ['select', 'insert'] },
          { name: 'public.notes', rights: ['select'], note: 'Row-level security limits the rows.' },
        ],
      }),
      close: async () => {},
      describe: () => ({
        type: 'database',
        source: [
          { name: 'Host', value: 'db.internal' },
          { name: 'Port', value: '5432' },
          { name: 'Database', value: 'crm' },
          { name: 'User', value: 'zelkova' },
          { name: 'TLS', value: 'On' },
        ],
        operations: [
          { name: 'findAccount', effect: 'read', statement: 'select id, name, email\nfrom accounts\nwhere email = :email' },
          { name: 'addAccount', effect: 'write', statement: 'insert into accounts (name, email)\nvalues (:name, :email)\nreturning id' },
        ],
      }),
    },
    {
      adapter: 'files',
      kind: 'gdrive',
      secret: 'connection.files',
      open: async () => ({}),
      close: async () => {},
      describe: () => ({ type: 'storage', source: [{ name: 'Shared drive', value: 'Reports' }, { name: 'Root folder', value: '/zelkova' }], operations: null }),
    },
    // A browser adapter, so that the Adapters page links it to its connection.
    { adapter: 'portal-site', kind: 'browser', secret: null, open: async () => ({}), close: async () => {} },
  ];
  const contributions = [
    loggerContribution,
    identityContribution,
    runtimeContribution,
    schedulerContribution,
    llmContribution(MODELS),
    accessContribution(bindings),
    browserContribution,
  ];
  const secretStore = fakeSecretStore();
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    secretStore: options.secretStore ?? secretStore,
    contributions,
    nodeEnv: 'test',
    out: () => {},
  };
  const migrateDb = new Kysely<Database>({ dialect: storeOptions.connection.createDialect() });
  const migrateLogger = createLogger({ store: { db: migrateDb, crypto: noCrypto }, out: () => {} });
  await migrate({ ...storeOptions, logger: migrateLogger });
  await migrateLogger.close();
  await migrateDb.destroy();

  const store: OpenSystemStore = await openSystemStore(storeOptions);
  const logger: RunningLogger = createLogger({ store, out: () => {} });
  store.attachLogger(logger);
  const oidc = await startFakeOidcProvider();
  const identity = await createIdentity({
    store,
    logger,
    settings: {
      publicUrl: url,
      // Most tests sign the owner in with a password. The tests of the factor rule turn it on.
      requireMfaForAdmins: options.requireMfaForAdmins ?? false,
      // The fake provider answers for each chat service.
      linkProviders: (['slack', 'discord', 'oidc'] as const).map((provider) => ({
        provider,
        issuer: oidc.issuer,
        clientId: FAKE_CLIENT_ID,
        clientSecret: `identity.link.${provider}`,
      })),
    },
    clientMetadataFetch: testClientMetadataTransport(OAUTH_DOCUMENTS),
  });
  const workflows = defineWorkflows([MonthlySalesReport, WeeklyDigest, Payroll, TeamDigest], { out: () => {} });
  const access: RunningAccess = await createAccess({
    roles: defineRoles({ reporter: ['reports:run'], payroll: ['finance:run'], approver: [APPROVE_PERMISSION] }),
    declared: workflows.declared(),
    identity: identity.roles,
    logger,
    secrets: store.secrets,
    bindings,
    out: () => {},
  });
  // The admin methods of identity, for the People page, check each permission through access management.
  identity.attachAccess(access);
  const browser = createBrowser({ store, logger, access, declarations: BROWSER_CONNECTIONS, instanceId: 'console-test', publicUrl: url, out: () => {} });
  // No browser worker runs. A fake driver passes the session check of each upload (#412).
  for (const { name } of BROWSER_CONNECTIONS) {
    browser.drivers.set(name, {
      check: async (state) => state,
      openLoginView: async () => {
        throw new Error('The console tests open no login view.');
      },
    });
  }
  await browser.start();
  const test = testExecutor();
  const runtime: RunningRuntime = await createRuntime({
    store,
    connection: storeOptions.connection,
    logger,
    access,
    workflows,
    executor: test.factory,
    publicUrl: url,
    reloginRule: browser.reloginRule,
    out: () => {},
  });
  browser.useRelogins(runtime.relogins);
  logger.attachReader({ access, runStarters: (ids) => runStarters(store, ids) });
  const executor = test.executor();
  const scheduler = createScheduler({
    store,
    logger,
    access,
    router: runtime.router,
    workflows,
    settings: { tick: '1h' },
    out: () => {},
  });
  identity.on('account.suspended', (accountId) => void scheduler.pauseSchedulesOf(accountId));

  const llm: RunningLlm = await createLlm({
    models: MODELS,
    secrets: store.secrets,
    store,
    access,
    workflows: new Set(workflows.all().map((workflow) => workflow.name)),
    logger,
    out: () => {},
  });

  // The tools module, for the Data contexts page. The tests call no tool.
  const contexts = defineContexts([CrmContext, ArchiveContext], { adapters: defineAdapters({}), models: Object.keys(MODELS) });
  const tools = createTools({
    tools: defineTools([fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' })], { contexts }),
    data: createData({ contexts, access }),
    access,
    hooks: runHooks,
    logger,
  });

  const server = createServer({
    identity,
    access,
    router: runtime.router,
    runs: runtime.runs,
    logger,
    store,
    llm,
    tools,
    settings: { publicUrl: url, port },
    schedules: scheduler.admin,
    browser: browser.connections,
    console: { title: CONSOLE_TITLE, links: CONSOLE_LINKS },
    contributions,
    consoleRoot,
    // The build of the test is the built-in console in a different directory.
    builtInConsole: true,
    host: 'localhost',
    out: () => {},
  });
  await server.listen();

  // create-owner works only while no active owner exists. So Bob becomes the owner
  // first and becomes a member at once. Then Alice becomes the owner.
  const invite = async (email: string, displayName: string): Promise<Person> => {
    const { account, inviteUrl } = await identity.createOwner({ email, displayName });
    return { id: account.id, email, displayName, inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1) };
  };
  const activate = async (person: Person): Promise<void> => {
    const response = await fetch(`${url}/auth/invite/${person.inviteToken}`, {
      method: 'POST',
      headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (response.status !== 200) throw new Error(`The invitation failed: ${response.status} ${await response.text()}`);
  };
  const sessionCookie = async (person: Person): Promise<string> => {
    const response = await fetch(`${url}/auth/sign-in/email`, {
      method: 'POST',
      headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ email: person.email, password: PASSWORD }),
    });
    if (response.status !== 200) throw new Error(`The sign-in failed: ${response.status} ${await response.text()}`);
    return response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
  };
  const bob = await invite('bob@example.com', 'Bob');
  await activate(bob);
  await pg.query(`update accounts set system_role = 'member' where id = $1`, [bob.id]);
  const alice = await invite('alice@example.com', 'Alice');
  await activate(alice);
  for (const id of [alice.id, bob.id]) {
    await pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'reporter', $2)`, [id, alice.id]);
  }
  await pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'approver', $2)`, [bob.id, alice.id]);
  const seedSecret = async (name: string, value: string): Promise<void> =>
    options.secretStore === 'database'
      ? store.secrets.put(name, { value }, alice.id)
      : putSecret({ store, secretStore }, name, value, alice.id);
  for (const provider of ['slack', 'discord', 'oidc']) {
    await seedSecret(`identity.link.${provider}`, FAKE_CLIENT_SECRET);
  }
  // The put of the CRM password opens `crm-db`, with no restart. The tests start after it opens.
  await seedSecret('connection.crm-db', CRM_PASSWORD);
  for (let attempt = 0; access.connections().find((c) => c.adapter === 'crm-db')?.status !== 'available'; attempt += 1) {
    if (attempt === 100) throw new Error('The adapter crm-db did not open.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const aliceCaller = { accountId: alice.id, accountKind: 'person', via: { kind: 'session' } } as const;

  const queued = (id: RunId | string): QueuedRun => {
    const run = executor.enqueued.find((item) => item.runId === id);
    if (run === undefined) throw new Error(`The run ${id} is not in the test executor.`);
    return run;
  };

  const ids = createIdGenerator(systemClock);
  const waits = createWaitStore({ store, records: executor.host.records, logger, clock: systemClock });

  return {
    url,
    pg,
    secretStore,
    crmCredential() {
      const crmFind = { context: 'crm', operation: 'customerByEmail', requires: [], adapters: ['crm-db'] };
      return access.scope(() => access.operation(aliceCaller, crmFind, async (adapters) => adapters.get<{ credential: string | null }>('crm-db').credential));
    },
    identity,
    server,
    oidc,
    executor,
    browser,
    scheduler,
    alice,
    bob,
    activate,
    sessionCookie,
    queued,
    async start(id) {
      await executor.host.records.transition({ id: queued(id).runId, from: 'queued', to: 'running' });
    },
    async succeed(id, result) {
      const run = queued(id);
      const retentionMs = executor.host.workflows.get(run.workflow)?.retentionMs ?? executor.host.settings.defaultRetentionMs;
      await executor.host.records.transition({ id: run.runId, from: 'running', to: 'succeeded', result, retentionMs });
    },
    async openWait(id, wait) {
      return waits.open({
        id: ids('wait'),
        runId: queued(id).runId,
        name: 'approve',
        question: wait.question,
        answerSchema: wait.answerSchema,
        answerableBy: { permission: (wait.permission ?? APPROVE_PERMISSION) as `${string}:${string}`, excludeStarter: true },
      });
    },
    async openRelogin(id, connection) {
      const opened = await waits.openRelogin(
        {
          id: ids('wait'),
          runId: queued(id).runId,
          name: `relogin:${connection}:1`,
          question: reloginQuestion(connection, loginViewUrl(url, connection)),
          answerSchema: { type: 'object', additionalProperties: false },
        },
        async (tx) => (await browser.reloginRule(connection, null, tx)) ?? null,
      );
      if (opened === null || opened === 'retry') throw new Error(`The browser module opened no re-login wait for ${connection}.`);
      return opened;
    },
    async resume(id, waitId) {
      const run = queued(id);
      const retentionMs = executor.host.workflows.get(run.workflow)?.retentionMs ?? executor.host.settings.defaultRetentionMs;
      await waits.close({ runId: run.runId, waitId, name: 'approve', retentionMs });
    },
    async stepResult(id, engineName, value) {
      return (await store.crypto.encrypt(value, stepEncContext(queued(id).runId, engineName))).toString('base64');
    },
    async close() {
      await server.close();
      await llm.close();
      await scheduler.close();
      await runtime.close();
      await browser.close();
      await access.close();
      await logger.close();
      await store.close();
      await pg.close();
      await oidc.close();
    },
  };
}

/** Removes a directory that `buildConsole` made. */
export async function removeBuild(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
