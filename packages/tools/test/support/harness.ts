import { randomBytes } from 'node:crypto';

import { Kysely } from 'kysely';

import { createIdGenerator, systemClock } from '@zelkovajs/contracts';
import type { AccountId, Caller, RequestId, RunId } from '@zelkovajs/contracts';
import { createAccess, defineRoles } from '@zelkovajs/access';
import type { RoleDefinition, RunningAccess } from '@zelkovajs/access';
import { createData, defineAdapters, defineContexts } from '@zelkovajs/data';
import type { ConfiguredAdapter, ContextClass, DataModule } from '@zelkovajs/data';
import { identityContribution } from '@zelkovajs/identity';
import { createLogger, loggerContribution } from '@zelkovajs/logger';
import type { NewLogEntry, RunningLogger } from '@zelkovajs/logger';
import { createRuntime, defineWorkflows, memoryExecutor, runHooks, runtimeContribution } from '@zelkovajs/runtime';
import type { MemoryExecutor, RunningRuntime, WorkflowClass } from '@zelkovajs/runtime';
import { envMasterKeyProvider, migrate, openSystemStore } from '@zelkovajs/store';
import type { Database, OpenSystemStore, StoreOptions } from '@zelkovajs/store';

// `@zelkovajs/testing` owns the PGlite connection. The testing package depends on
// this package, so the tests import its source file by a relative path.
// The testing package builds `createTestingModule` on this package, and the module
// hides the store, the executor and the roles. So this harness keeps its own setup.
// The other helpers come from the store and access tests.
import { FakeRoles, sessionCaller } from '../../../access/test/support/fakes.js';
import { newPglite, pgliteConnection } from '../../../testing/src/pglite.js';
import { noCrypto } from '../../../store/test/support/harness.js';
import { createTools, defineTools, mergeDeclared, runtimeTools } from '../../src/index.js';
import type { ToolDefinition, ToolRegistry, ToolSettingsInput, ToolsModule } from '../../src/index.js';

export { sessionCaller };

export interface HarnessOptions {
  workflows: readonly WorkflowClass[];
  contexts: readonly ContextClass[];
  tools: readonly ToolDefinition[];
  adapters: Record<string, ConfiguredAdapter>;
  /** The credential of each secret. A missing secret makes its adapter unavailable. */
  secrets?: Record<string, string>;
  /** The roles file. The default grants `reports:run` to `reporter`, `crm:read` to `analyst` and `crm:write` to `editor`. */
  roles?: Record<string, RoleDefinition>;
  settings?: ToolSettingsInput;
}

export interface Harness {
  store: OpenSystemStore;
  logger: RunningLogger;
  access: RunningAccess;
  data: DataModule;
  registry: ToolRegistry;
  tools: ToolsModule;
  runtime: RunningRuntime;
  memory: MemoryExecutor;
  /** Each entry that the tools module wrote. */
  entries: NewLogEntry[];
  /** Alice has the roles `reporter`, `analyst` and `editor`. */
  alice: AccountId;
  /** Bob has the role `reporter` only. */
  bob: AccountId;
  /** Submits a run for the caller and waits until the engine is idle. */
  run(caller: Caller, workflow: string, input?: unknown): Promise<RunId>;
  close(): Promise<void>;
}

const ids = createIdGenerator(systemClock);

/**
 * A migrated embedded database, the store, the logger, access management on fake
 * roles with the adapters of the options, the data contexts, the tools module and the
 * runtime on the in-memory engine.
 */
export async function newHarness(options: HarnessOptions): Promise<Harness> {
  const pg = await newPglite();
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    contributions: [loggerContribution, identityContribution, runtimeContribution],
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
  for (const [id, name] of [[alice, 'Alice'], [bob, 'Bob']] as const) {
    await pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', 'member')`,
      [id, name, `${name.toLowerCase()}@example.com`],
    );
  }
  const roles = new FakeRoles();
  roles.set(alice, { appRoles: ['reporter', 'analyst', 'editor'] });
  roles.set(bob, { appRoles: ['reporter'] });

  // The startup order of the application: adapters, contexts, tools, then workflows.
  const adapters = defineAdapters(options.adapters);
  const contexts = defineContexts(options.contexts, { adapters, others: options.workflows });
  const registry = defineTools(options.tools, { contexts });
  const workflows = defineWorkflows(options.workflows, { tools: registry.names(), out: () => {} });

  const secrets = options.secrets ?? {};
  const access = await createAccess({
    roles: options.roles ?? defineRoles({ reporter: ['reports:run'], analyst: ['crm:read'], editor: ['crm:write'] }),
    declared: mergeDeclared(workflows.declared(), contexts.declared(), registry.declared()),
    identity: roles,
    logger,
    secrets: {
      async use(name) {
        const value = secrets[name];
        if (value === undefined) throw new Error(`The secret "${name}" does not exist.`);
        return value;
      },
    },
    bindings: adapters.bindings(),
    out: () => {},
  });
  const data = createData({ contexts, access });
  const entries: NewLogEntry[] = [];
  const tools = createTools({
    tools: registry,
    data,
    access,
    hooks: runHooks,
    logger: {
      write(entry) {
        entries.push(entry);
        logger.write(entry);
      },
    },
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
  });
  const memory = memoryExecutor({ tools: runtimeTools(tools), random: () => 0.5, out: () => {} });
  const runtime = await createRuntime({
    store,
    connection: storeOptions.connection,
    logger,
    access,
    workflows,
    executor: memory.factory,
    // Short retries keep the tests fast.
    settings: { defaultRetry: { attempts: 3, initial: '1ms', max: '1ms' } },
    out: () => {},
  });

  return {
    store,
    logger,
    access,
    data,
    registry,
    tools,
    runtime,
    memory,
    entries,
    alice,
    bob,
    async run(caller, workflow, input = {}) {
      const { run } = await access.scope(() =>
        runtime.router.submit({
          requestId: ids('req') as RequestId,
          receivedAt: new Date().toISOString(),
          trigger: 'api',
          caller,
          workflow,
          input,
        }),
      );
      await memory.idle();
      return run.id;
    },
    async close() {
      await runtime.close();
      await access.close();
      await logger.close();
      await store.close();
      await pg.close();
    },
  };
}
