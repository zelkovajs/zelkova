import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { z } from 'zod';

import type { AccountId } from '../../../src/contracts/index.js';
import { createAccess, defineRoles } from '../../../src/access/index.js';
import type { RunningAccess } from '../../../src/access/index.js';
import { createIdentity, identityContribution } from '../../../src/identity/index.js';
import type { IdentityModule } from '../../../src/identity/index.js';
import { llmContribution } from '../../../src/llm/index.js';
import { createLogger, loggerContribution } from '../../../src/logger/index.js';
import type { RunningLogger } from '../../../src/logger/index.js';
import { Workflow, createRuntime, defineWorkflows, runStarters, runtimeContribution } from '../../../src/runtime/index.js';
import type { RunningRuntime, WorkflowContext } from '../../../src/runtime/index.js';
import { envMasterKeyProvider, migrate, openSystemStore } from '../../../src/store/index.js';
import type { Database, OpenSystemStore, StoreContribution, StoreOptions } from '../../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
// The testing module starts no web server, so this harness keeps its own setup.
// The other helpers come from the store and runtime tests.
import { testExecutor } from '../../runtime/support/harness.js';
import type { TestExecutor } from '../../runtime/support/harness.js';
import { newPglite, pgliteConnection } from '../../../src/testing/pglite.js';
import { noCrypto } from '../../store/support/harness.js';
import { createServer } from '../../../src/server/index.js';
import { testTransport } from '../../identity/support/oauth.js';
import type { RunningServer, ServerOptions } from '../../../src/server/index.js';

export const PUBLIC_URL = 'https://zelkova.test';
export const PASSWORD = 'correct horse battery';

/** The HTML of the console's `index.html` in the tests. */
export const INDEX_HTML = '<!doctype html><title>Zelkova</title>';

// Five workflows. The role `reporter` grants `reports:run`, so it allows two of them.
const input = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) });

@Workflow({ name: 'monthly-sales-report', description: 'Drafts the sales report.', input, version: 1, permissions: ['reports:run'] })
export class MonthlySalesReport {
  async run(): Promise<unknown> {
    return null;
  }
}

@Workflow({ name: 'weekly-digest', description: 'Writes the weekly digest.', input: z.object({}), version: 1, permissions: ['reports:run'] })
export class WeeklyDigest {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.section('Write', async () => null);
  }
}

@Workflow({ name: 'crm-export', description: 'Exports the CRM.', input: z.object({}), version: 1, permissions: ['crm:read'] })
export class CrmExport {
  async run(): Promise<unknown> {
    return null;
  }
}

@Workflow({ name: 'payroll', description: 'Runs the payroll.', input: z.object({}), version: 1, permissions: ['finance:run'] })
export class Payroll {
  async run(): Promise<unknown> {
    return null;
  }
}

@Workflow({
  name: 'crm-report',
  description: 'Reports on the CRM.',
  input: z.object({}),
  version: 1,
  permissions: ['crm:read', 'reports:run'],
})
export class CrmReport {
  async run(): Promise<unknown> {
    return null;
  }
}

export interface ServerHarness {
  /** The secret store of the store. A test puts each value in it. */
  secretStore: FakeSecretStore;
  pg: PGlite;
  store: OpenSystemStore;
  logger: RunningLogger;
  identity: IdentityModule;
  access: RunningAccess;
  runtime: RunningRuntime;
  executor: TestExecutor;
  server: RunningServer;
  contributions: StoreContribution[];
  /** The options of `store`. A test opens a second store on the same database with them. */
  storeOptions: StoreOptions;
  /** Each standard output line of the server, parsed. */
  lines: Record<string, unknown>[];
  /** The owner Alice, with the role `reporter`. */
  alice: { id: AccountId; cookie: string };
  /** The member Bob, with the role `reporter`. */
  bob: { id: AccountId; cookie: string };
  /** Makes a second server on the same modules, with changes to its options. */
  serverWith(changes: Partial<ServerOptions>): RunningServer;
  close(): Promise<void>;
}

/** The `name=value` pairs of the Set-Cookie headers, for the Cookie header of the next request. */
export function cookiesOf(setCookie: string | string[] | number | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : typeof setCookie === 'string' ? [setCookie] : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

/**
 * A migrated embedded database, the store, the logger, identity, access management, the
 * runtime with a test executor, and the server with a console directory.
 */
export async function newServerHarness(): Promise<ServerHarness> {
  const pg = await newPglite();
  // The LLM contribution adds `model_settings`, for the tests of `/v1/admin/models`.
  const contributions = [loggerContribution, identityContribution, runtimeContribution, llmContribution({})];
  const secretStore = fakeSecretStore();
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    secretStore,
    contributions,
    nodeEnv: 'test',
    out: () => {},
  };
  const migrateDb = new Kysely<Database>({ dialect: storeOptions.connection.createDialect() });
  const migrateLogger = createLogger({ store: { db: migrateDb, crypto: noCrypto }, out: () => {} });
  await migrate({ ...storeOptions, logger: migrateLogger });
  await migrateLogger.close();
  await migrateDb.destroy();

  const store = await openSystemStore(storeOptions);
  const logger = createLogger({ store, out: () => {} });
  store.attachLogger(logger);
  // The in-process transport serves the client of the OAuth tests: `CLIENT_ID` of the identity tests.
  // The owners sign in with a password only, so the rule of a second factor is off.
  const identity = await createIdentity({
    store,
    logger,
    settings: { publicUrl: PUBLIC_URL, requireMfaForAdmins: false },
    clientMetadataFetch: testTransport,
  });

  const workflows = defineWorkflows([MonthlySalesReport, WeeklyDigest, CrmExport, Payroll, CrmReport], { out: () => {} });
  const access = await createAccess({
    roles: defineRoles({ reporter: ['reports:run'], analyst: ['crm:read'], payroll: ['finance:run'] }),
    declared: workflows.declared(),
    identity: identity.roles,
    logger,
    secrets: store.secrets,
    out: () => {},
  });
  identity.attachAccess(access);
  const test = testExecutor();
  const runtime = await createRuntime({
    store,
    connection: storeOptions.connection,
    logger,
    access,
    workflows,
    executor: test.factory,
    out: () => {},
  });
  logger.attachReader({ access, runStarters: (ids) => runStarters(store, ids) });

  const consoleRoot = await mkdtemp(join(tmpdir(), 'zelkova-console-'));
  await writeFile(join(consoleRoot, 'index.html'), INDEX_HTML);
  await writeFile(join(consoleRoot, 'app.js'), 'console.log("zelkova");');

  const lines: Record<string, unknown>[] = [];
  const base: ServerOptions = {
    identity,
    access,
    router: runtime.router,
    runs: runtime.runs,
    logger,
    store,
    settings: { publicUrl: PUBLIC_URL },
    contributions,
    consoleRoot,
    out: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  };
  const servers: RunningServer[] = [];
  const serverWith = (changes: Partial<ServerOptions>): RunningServer => {
    const made = createServer({ ...base, ...changes });
    servers.push(made);
    return made;
  };
  const server = serverWith({});

  // create-owner works only while no active owner exists. So Bob becomes the owner
  // first, and then the test makes him a member before Alice becomes the owner.
  const bob = await activeOwner(server, identity, 'bob@example.com', 'Bob');
  await pg.query(`update accounts set system_role = 'member' where id = $1`, [bob.id]);
  const alice = await activeOwner(server, identity, 'alice@example.com', 'Alice');
  for (const id of [alice.id, bob.id]) {
    await pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'reporter', $2)`, [id, alice.id]);
  }

  return {
    pg,
    store,
    storeOptions,
    secretStore,
    logger,
    identity,
    access,
    runtime,
    executor: test.executor(),
    server,
    contributions,
    lines,
    alice,
    bob,
    serverWith,
    async close() {
      for (const made of servers) await made.close();
      await runtime.close();
      await access.close();
      await logger.close();
      await store.close();
      await pg.close();
      await rm(consoleRoot, { recursive: true, force: true });
    },
  };
}

/** Creates an owner and accepts the invitation through the `/auth` mount of the server. */
async function activeOwner(
  server: RunningServer,
  identity: IdentityModule,
  email: string,
  displayName: string,
): Promise<{ id: AccountId; cookie: string }> {
  const { account, inviteUrl } = await identity.createOwner({ email, displayName });
  const token = inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
  const response = await server.fastify.inject({
    method: 'POST',
    url: `/auth/invite/${token}`,
    headers: { origin: PUBLIC_URL, 'content-type': 'application/json' },
    payload: JSON.stringify({ password: PASSWORD }),
  });
  if (response.statusCode !== 200) throw new Error(`The invitation failed: ${response.statusCode} ${response.body}`);
  return { id: account.id, cookie: cookiesOf(response.headers['set-cookie']) };
}
