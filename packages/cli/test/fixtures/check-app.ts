import { z } from 'zod';

import {
  DataContext,
  DataSource,
  Injectable,
  Operation,
  Workflow,
  ZelkovaModule,
  defineRoles,
  fromOperation,
} from '@zelkovajs/core';
import type { DataAdapterClient } from '@zelkovajs/core';
import { DatabaseAdapter, configureAdapter, markBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterOperation, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

// The application modules of the `zelkova check` tests. An entry file in a temporary
// project imports this file, as the entry file of a real application imports its module.

@DatabaseAdapter({ kind: 'check-fake' })
class FakeDatabase implements DataAdapter {
  operations(): Record<string, AdapterOperation> {
    return { salesByMonth: { input: z.object({ month: z.string() }), effect: 'read' } };
  }
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async execute(): Promise<unknown> {
    return null;
  }
}

@DataContext('crm')
class CrmContext {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  @Operation({ input: z.object({ month: z.string() }), permissions: ['crm:read'] })
  salesByMonth(input: { month: string }) {
    return this.db.execute('salesByMonth', input);
  }
}

const tools = [fromOperation('crm.salesByMonth', { name: 'sales_by_month', description: 'Sales for one month' })];
const adapters = { 'crm-db': configureAdapter(FakeDatabase, {}) };

@Injectable()
class Labels {
  label(): string {
    return 'report';
  }
}

@Workflow({ name: 'report', description: 'Drafts a report.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Report {
  constructor(readonly labels: Labels) {}
  async run(): Promise<unknown> {
    return this.labels.label();
  }
}

/** An application with no problem. */
@ZelkovaModule({
  workflows: [Report],
  tools,
  roles: defineRoles({ analyst: ['reports:run', 'crm:read'] }),
  contexts: [CrmContext],
  adapters,
  providers: [Labels],
})
export class GoodModule {}

/** Acceptance test 3: a misspelt permission in a role, and a tool listed twice. */
@ZelkovaModule({
  workflows: [Report],
  tools: [...tools, ...tools],
  roles: { analyst: ['reports:run', 'crm:raed'] },
  contexts: [CrmContext],
  adapters,
  providers: [Labels],
})
export class BrokenModule {}

/**
 * Acceptance test 11. A bundler built on esbuild calls each decorator as a function and
 * records no constructor parameter types. This class does the same, so SWC adds no metadata.
 */
class BundledReport {
  constructor(readonly labels: Labels) {}
  async run(): Promise<unknown> {
    return this.labels.label();
  }
}
Workflow({ name: 'bundled-report', description: 'Drafts a report.', input: z.object({}), version: 1, permissions: ['reports:run'] })(
  BundledReport,
);

@ZelkovaModule({ workflows: [BundledReport], roles: defineRoles({ analyst: ['reports:run'] }), providers: [Labels] })
export class BundledModule {}

/** A browser adapter, as `@BrowserAdapter` of `@zelkovajs/adapter-browser` marks one. */
@DatabaseAdapter({ kind: 'check-browser' })
class FakeBrowser extends FakeDatabase {}
markBrowserAdapter(FakeBrowser);

/**
 * Acceptance test 25 of section Browser connections: an application with a browser adapter.
 * Step 2 also checks the connection of the adapter and a role for `connections:portal` (#409).
 */
const portal = { connection: 'portal', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login' };
@ZelkovaModule({ adapters: { 'portal-web': configureAdapter(FakeBrowser, portal) }, roles: defineRoles({ 'portal-user': ['connections:portal'] }) })
export class BrowserModule {}
