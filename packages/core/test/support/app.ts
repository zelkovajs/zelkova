import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PGlite } from '@electric-sql/pglite';
import { z } from 'zod';

import { memoryExecutor } from '../../src/runtime/index.js';
import type { ExecutorFactory, MemoryExecutor } from '../../src/runtime/index.js';
import { envMasterKeyProvider } from '../../src/store/index.js';
import type { MasterKeyProvider, StoreConnection } from '../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
// The core tests do not use `createTestingModule`, because the testing module starts
// the application through the core itself.
import { newPglite, pgliteConnection } from '../../src/testing/pglite.js';
import {
  DataContext,
  DataSource,
  Injectable,
  Operation,
  Workflow,
  ZelkovaModule,
  defineRoles,
  fromOperation,
  loadConfig,
  migrateApplication,
  moduleContributions,
  setting,
} from '../../src/index.js';
import { DatabaseAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { CreateOptions, DataAdapterClient, ExecutorDeps, WorkflowContext } from '../../src/index.js';
import type { AdapterOperation, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

/** The host of each fake database adapter that opened, in open order. */
export const opened: string[] = [];

@DatabaseAdapter({ kind: 'fake' })
export class FakeDatabase implements DataAdapter {
  constructor(private readonly config: { host: string }) {}
  operations(): Record<string, AdapterOperation> {
    return { salesByMonth: { input: z.object({ month: z.string() }), effect: 'read' } };
  }
  async open(): Promise<void> {
    opened.push(this.config.host);
  }
  async close(): Promise<void> {}
  async execute(_operation: string, input: unknown): Promise<unknown> {
    return { host: this.config.host, input };
  }
}

@DataContext('crm')
export class CrmContext {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  @Operation({ input: z.object({ month: z.string() }), permissions: ['crm:read'] })
  salesByMonth(input: { month: string }) {
    return this.db.execute('salesByMonth', input);
  }
}

export const tools = [fromOperation('crm.salesByMonth', { name: 'sales_by_month', description: 'Sales for one month' })];

/** A provider with no dependencies. */
export class Labels {
  label(): string {
    return 'report';
  }
}

/** A provider that injects another provider. */
@Injectable()
export class Formatter {
  constructor(readonly inner: Labels) {}
  format(value: unknown): string {
    return `${this.inner.label()}: ${JSON.stringify(value)}`;
  }
}

@Workflow({
  name: 'monthly-sales-report',
  description: 'Drafts the sales report.',
  input: z.object({ month: z.string() }),
  version: 1,
  permissions: ['reports:run'],
})
export class MonthlySalesReport {
  constructor(private readonly formatter: Formatter) {}

  async run(input: { month: string }, ctx: WorkflowContext): Promise<unknown> {
    const rows = await ctx.step('load-sales', () => ctx.tools.call('sales_by_month', { month: input.month }));
    return { text: this.formatter.format(rows) };
  }
}

export const adapters = { 'crm-db': configureAdapter(FakeDatabase, { host: setting('app.crm.host') }) };

export const roles = defineRoles({ analyst: ['reports:run', 'crm:read'] });

@ZelkovaModule({
  workflows: [MonthlySalesReport],
  tools,
  roles,
  contexts: [CrmContext],
  adapters,
  providers: [Labels, Formatter],
})
export class AppModule {}

/** A temporary project directory. Each file goes into it as it is. */
export interface Project {
  dir: string;
  remove(): Promise<void>;
}

export async function newProject(files: Record<string, string>): Promise<Project> {
  const dir = await mkdtemp(join(tmpdir(), 'zelkova-app-'));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

/** A configuration file that exports `values` as its default. */
export function configFile(values: unknown): string {
  return `export default ${JSON.stringify(values, null, 2)};\n`;
}

export const BASE_CONFIG = {
  server: { publicUrl: 'http://localhost:8080', port: 0 },
  app: { crm: { host: 'crm-db.internal' } },
};

export interface Database {
  pg: PGlite;
  connection: StoreConnection;
  masterKeyProvider: MasterKeyProvider;
  close(): Promise<void>;
}

export async function newDatabase(): Promise<Database> {
  const pg = await newPglite();
  return {
    pg,
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    close: () => pg.close(),
  };
}

/** Applies every migration of milestone 1 to the database, as `zelkova migrate` does. */
export async function migrated(db: Database, dir: string, env: Record<string, string> = {}): Promise<void> {
  const config = await loadConfig({ cwd: dir, env });
  await migrateApplication({
    config,
    access: { connection: db.connection, masterKeyProvider: db.masterKeyProvider, databaseUrl: null },
    contributions: moduleContributions({ databaseUrl: null }),
    env: {},
    out: () => {},
  });
}

export interface TestEngine {
  memory: MemoryExecutor | null;
  /** The `runtime.maxRunning` that the runtime gave the executor. */
  maxRunning: number | null;
}

/** The options of `Zelkova.create` for a test: the embedded database and the in-memory engine. */
export function testOptions(db: Database, dir: string, env: Record<string, string> = {}, engine?: TestEngine): CreateOptions {
  return {
    cwd: dir,
    env,
    connection: db.connection,
    masterKeyProvider: db.masterKeyProvider,
    executor(deps: ExecutorDeps): ExecutorFactory {
      const memory = memoryExecutor({ instantiate: deps.instantiate, tools: deps.tools, out: () => {} });
      if (engine !== undefined) engine.memory = memory;
      return (host) => {
        if (engine !== undefined) engine.maxRunning = host.settings.maxRunning;
        return memory.factory(host);
      };
    },
    consoleRoot: null,
    host: '127.0.0.1',
    handleSignals: false,
    out: () => {},
  };
}
