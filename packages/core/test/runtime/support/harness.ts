import { randomBytes } from 'node:crypto';

import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import { Kysely } from 'kysely';
import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../../src/contracts/index.js';
import type { AccountId, Caller, Clock, InternalRequest, Permission, RequestId } from '../../../src/contracts/index.js';
import { createAccess, defineRoles } from '../../../src/access/index.js';
import type { DeclaredPermissions, RunningAccess } from '../../../src/access/index.js';
import { identityContribution } from '../../../src/identity/index.js';
import { createLogger, loggerContribution } from '../../../src/logger/index.js';
import type { RunningLogger } from '../../../src/logger/index.js';
import { envMasterKeyProvider, migrate, openSystemStore } from '../../../src/store/index.js';
import type { Database, OpenSystemStore, StoreContribution, StoreOptions } from '../../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
// The testing package builds `createTestingModule` on this package, and the module
// hides the store, the executor and the roles. So this harness keeps its own setup.
// The other helpers come from the store and access tests.
import { FakeRoles, grantCaller, sessionCaller } from '../../access/support/fakes.js';
import { newPglite, pgliteConnection } from '../../../src/testing/pglite.js';
import { noCrypto } from '../../store/support/harness.js';
import { Workflow, createRuntime, defineWorkflows, memoryExecutor, runtimeContribution } from '../../../src/runtime/index.js';
import type {
  EngineStep,
  Executor,
  RuntimeOptions,
  ExecutorFactory,
  ExecutorHost,
  MemoryExecutor,
  MemoryExecutorOptions,
  QueuedRun,
  RunningRuntime,
  RuntimeSettingsInput,
  WorkflowClass,
  WorkflowContext,
  WorkflowRegistry,
} from '../../../src/runtime/index.js';

export { grantCaller, sessionCaller };

export const salesInput = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), note: z.string().optional() });

@Workflow({
  name: 'monthly-sales-report',
  description: 'Drafts the sales report of one month.',
  input: salesInput,
  version: 2,
  permissions: ['reports:run'],
})
export class MonthlySalesReport {
  async run(input: z.infer<typeof salesInput>, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('draft', async () => ({ month: input.month }));
  }
}

@Workflow({
  name: 'crm-export',
  description: 'Exports the CRM accounts.',
  input: z.object({}),
  version: 1,
  permissions: ['crm:read', 'reports:run'],
})
export class CrmExport {
  async run(): Promise<unknown> {
    return null;
  }
}

/**
 * An executor that executes nothing by itself. A test drives each run through the
 * real run record with `succeed` and `fail`.
 */
export interface TestExecutor extends Executor {
  host: ExecutorHost;
  enqueued: QueuedRun[];
  /** Moves the run from `queued` to `running`, and then to `succeeded` with the result. */
  succeed(run: QueuedRun, result: unknown): Promise<void>;
  /** Makes each later `enqueue` call throw. */
  failEnqueue: boolean;
  /** Called after each `enqueue`. */
  onEnqueue?: (run: QueuedRun) => void;
  /** The engine steps that `steps` returns for each run. A test sets them. */
  engineSteps: Map<string, EngineStep[]>;
}

export function testExecutor(): { factory: ExecutorFactory; executor: () => TestExecutor } {
  let made: TestExecutor | undefined;
  return {
    factory(host) {
      const executor: TestExecutor = {
        host,
        enqueued: [],
        failEnqueue: false,
        engineSteps: new Map(),
        async steps(runId) {
          return executor.engineSteps.get(runId) ?? [];
        },
        async enqueue(run) {
          if (executor.failEnqueue) throw new Error('The engine is down.');
          executor.enqueued.push(run);
          executor.onEnqueue?.(run);
        },
        async succeed(run, result) {
          const retentionMs = host.workflows.get(run.workflow)?.retentionMs ?? host.settings.defaultRetentionMs;
          await host.records.transition({ id: run.runId, from: 'queued', to: 'running' });
          await host.records.transition({ id: run.runId, from: 'running', to: 'succeeded', result, retentionMs });
        },
      };
      made = executor;
      return executor;
    },
    executor() {
      if (made === undefined) throw new Error('The runtime did not make the executor.');
      return made;
    },
  };
}

export interface Harness {
  /** The secret store of the store. A test puts each value in it. */
  secretStore: FakeSecretStore;
  pg: Awaited<ReturnType<typeof newPglite>>;
  store: OpenSystemStore;
  logger: RunningLogger;
  access: RunningAccess;
  roles: FakeRoles;
  workflows: WorkflowRegistry;
  runtime: RunningRuntime;
  /** The test executor. A harness with `memory` has no test executor, and this getter then throws. */
  executor: TestExecutor;
  /** The in-memory engine, for a harness with `memory`. */
  memory: MemoryExecutor | undefined;
  lines: Record<string, unknown>[];
  alice: AccountId;
  bob: AccountId;
  carol: AccountId;
  close(): Promise<void>;
}

const ids = createIdGenerator(systemClock);

/** An `InternalRequest` from the caller, with a new request ID. */
export function request(caller: Caller, workflow: string, input: unknown, extra: Partial<InternalRequest> = {}): InternalRequest {
  return {
    requestId: ids('req') as RequestId,
    receivedAt: new Date().toISOString(),
    trigger: 'api',
    caller,
    workflow,
    input,
    ...extra,
  };
}

export interface HarnessOptions {
  settings?: RuntimeSettingsInput;
  clock?: Clock;
  /** Executes the runs on the in-memory engine, not on the test executor. */
  memory?: MemoryExecutorOptions;
  /** Another executor, for example `dbosExecutor` on a fake DBOS. */
  executor?: ExecutorFactory;
  /** More workflow classes, beside the two of this file. */
  workflows?: readonly WorkflowClass[];
  /** More roles, beside `reporter` and `analyst`. A workflow of the test must declare each permission of them. */
  roles?: Readonly<Record<string, readonly Permission[]>>;
  metrics?: RuntimeOptions['metrics'];
  /** More store contributions, after the runtime. Their migrations run too. */
  contributions?: readonly StoreContribution[];
  /** The models whose permission `model:<name>` the roles can grant. */
  models?: readonly string[];
}

/**
 * A migrated embedded database, the store, the logger, access management on fake
 * roles and the runtime with a test executor or the in-memory engine. Alice has the role `reporter`
 * (`reports:run`). Bob has no role. Carol is an administrator.
 */
export async function newHarness(options: HarnessOptions = {}): Promise<Harness> {
  const pg = await newPglite();
  const secretStore = fakeSecretStore();
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    secretStore,
    contributions: [loggerContribution, identityContribution, runtimeContribution, ...(options.contributions ?? [])],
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

  const alice = ids('acc');
  const bob = ids('acc');
  const carol = ids('acc');
  for (const [id, name, role] of [[alice, 'Alice', 'member'], [bob, 'Bob', 'member'], [carol, 'Carol', 'admin']] as const) {
    await pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', $4)`,
      [id, name, `${name.toLowerCase()}@example.com`, role],
    );
  }
  const roles = new FakeRoles();
  roles.set(alice, { appRoles: ['reporter'] });
  roles.set(bob, {});
  roles.set(carol, { systemRole: 'admin' });

  const lines: Record<string, unknown>[] = [];
  const out = (line: string): void => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  };
  const workflows = defineWorkflows([MonthlySalesReport, CrmExport, ...(options.workflows ?? [])], { out });
  const access = await createAccess({
    roles: defineRoles({ reporter: ['reports:run'], analyst: ['crm:read'], ...options.roles }),
    declared: withModels(workflows.declared(), options.models ?? []),
    identity: roles,
    logger,
    secrets: store.secrets,
    out: () => {},
  });
  const test = testExecutor();
  const memory = options.memory === undefined ? undefined : memoryExecutor({ out, ...options.memory });
  const runtime = await createRuntime({
    store,
    connection: storeOptions.connection,
    logger,
    access,
    workflows,
    executor: options.executor ?? memory?.factory ?? test.factory,
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.metrics !== undefined ? { metrics: options.metrics } : {}),
    out,
  });

  return {
    pg,
    store,
    secretStore,
    logger,
    access,
    roles,
    workflows,
    runtime,
    get executor() {
      return test.executor();
    },
    memory,
    lines,
    alice,
    bob,
    carol,
    async close() {
      await runtime.close();
      await access.close();
      await logger.close();
      await store.close();
      await pg.close();
    },
  };
}

/** The declared permissions, with `model:<name>` for each model. */
function withModels(declared: DeclaredPermissions, models: readonly string[]): DeclaredPermissions {
  const all = new Map(declared.all());
  for (const name of models) all.set(`model:${name}`, [`model:${name}`]);
  return { all: () => all };
}
