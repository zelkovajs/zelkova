import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { build } from 'vite';
import { z } from 'zod';

import type { AccountId, RunId } from '@zelkovajs/contracts';
import { createAccess, defineRoles } from '@zelkovajs/access';
import type { RunningAccess } from '@zelkovajs/access';
import { createIdentity, identityContribution } from '@zelkovajs/identity';
import type { IdentityModule } from '@zelkovajs/identity';
import { createLogger, loggerContribution } from '@zelkovajs/logger';
import type { RunningLogger } from '@zelkovajs/logger';
import { Workflow, createRuntime, defineWorkflows, runtimeContribution } from '@zelkovajs/runtime';
import type { QueuedRun, RunningRuntime } from '@zelkovajs/runtime';
import { createServer } from '@zelkovajs/server';
import type { RunningServer } from '@zelkovajs/server';
import { envMasterKeyProvider, migrate, openSystemStore } from '@zelkovajs/store';
import type { Crypto, Database, OpenSystemStore, StoreOptions } from '@zelkovajs/store';

// The testing module (issue #23) will start an instance on its embedded PostgreSQL.
// Until then, this file starts the modules on PGlite with the helpers of the store
// and runtime tests, and the web server on a real local port.
import { testExecutor } from '../../../runtime/test/support/harness.js';
import type { TestExecutor } from '../../../runtime/test/support/harness.js';
import { newPglite, pgliteConnection } from '../../../store/test/support/pglite.js';

export const PASSWORD = 'correct horse battery';

const packageDir = fileURLToPath(new URL('../../', import.meta.url));

const noCrypto: Crypto = {
  encrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
  decrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
};

const salesInput = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).describe('The month, for example 2026-10') });

@Workflow({
  name: 'monthly-sales-report',
  description: 'Drafts the sales report of one month.',
  input: salesInput,
  version: 1,
  permissions: ['reports:run'],
})
export class MonthlySalesReport {
  async run(): Promise<unknown> {
    return null;
  }
}

@Workflow({ name: 'weekly-digest', description: 'Writes the weekly digest.', input: z.object({}), version: 2, permissions: ['reports:run'] })
export class WeeklyDigest {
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

export interface Person {
  id: AccountId;
  email: string;
  /** The token of the invitation. The person accepts it on the page `/invite/<token>`. */
  inviteToken: string;
}

export interface Instance {
  /** The public URL, for example `http://localhost:41234`. */
  url: string;
  pg: PGlite;
  identity: IdentityModule;
  server: RunningServer;
  executor: TestExecutor;
  /** The owner Alice, with the role `reporter`. Her invitation is open. */
  alice: Person;
  /** The member Bob, with the role `reporter`. His invitation is open. */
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
  close(): Promise<void>;
}

/** Builds the console with Vite into a new directory, and returns the directory. */
export async function buildConsole(): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), 'zelkova-console-build-'));
  await build({
    configFile: join(packageDir, 'vite.config.ts'),
    root: packageDir,
    mode: 'production',
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
  });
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
 */
export async function startInstance(consoleRoot: string): Promise<Instance> {
  const port = await freePort();
  const url = `http://localhost:${port}`;

  const pg = await newPglite();
  const contributions = [loggerContribution, identityContribution, runtimeContribution];
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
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
  const identity = await createIdentity({ store, logger, settings: { publicUrl: url } });
  const workflows = defineWorkflows([MonthlySalesReport, WeeklyDigest, Payroll], { out: () => {} });
  const access: RunningAccess = await createAccess({
    roles: defineRoles({ reporter: ['reports:run'], payroll: ['finance:run'] }),
    declared: workflows.declared(),
    identity: identity.roles,
    logger,
    secrets: store.secrets,
    out: () => {},
  });
  const test = testExecutor();
  const runtime: RunningRuntime = await createRuntime({
    store,
    connection: storeOptions.connection,
    logger,
    access,
    workflows,
    executor: test.factory,
    out: () => {},
  });
  const executor = test.executor();

  const server = createServer({
    identity,
    access,
    router: runtime.router,
    runs: runtime.runs,
    store,
    settings: { publicUrl: url, port },
    contributions,
    consoleRoot,
    host: 'localhost',
    out: () => {},
  });
  await server.listen();

  // create-owner works only while no active owner exists. So Bob becomes the owner
  // first and becomes a member at once. Then Alice becomes the owner.
  const invite = async (email: string, displayName: string): Promise<Person> => {
    const { account, inviteUrl } = await identity.createOwner({ email, displayName });
    return { id: account.id, email, inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1) };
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
  for (const id of [alice.id, bob.id]) {
    await pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'reporter', $2)`, [id, alice.id]);
  }

  const queued = (id: RunId | string): QueuedRun => {
    const run = executor.enqueued.find((item) => item.runId === id);
    if (run === undefined) throw new Error(`The run ${id} is not in the test executor.`);
    return run;
  };

  return {
    url,
    pg,
    identity,
    server,
    executor,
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
    async close() {
      await server.close();
      await runtime.close();
      await access.close();
      await logger.close();
      await store.close();
      await pg.close();
    },
  };
}

/** Removes a directory that `buildConsole` made. */
export async function removeBuild(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
