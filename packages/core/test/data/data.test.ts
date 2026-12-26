import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';

import { ALICE, FakeRoles, rejection, sessionCaller, startAccess } from '../access/support/fakes.js';
import {
  DataContext,
  DataSource,
  Operation,
  createData,
  FileSystemAdapter,
  defineAdapters,
  defineContexts,
  fileContext,
  withCallScope,
} from '../../src/data/index.js';
import { MemoryStorageAdapter } from '../../src/testing/memory-storage.js';
import { DatabaseAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { CallScope, DataAdapterClient } from '../../src/data/index.js';
import type { AdapterOperation, ConfiguredAdapter, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

const calls: Array<{ adapter: string; operation: string; input: unknown }> = [];

@DatabaseAdapter({ kind: 'memory' })
class MemoryDatabase implements DataAdapter {
  constructor(private readonly config: { name: string; credentials?: string; operations?: Record<string, AdapterOperation> }) {}
  operations() {
    return this.config.operations ?? { find: { input: z.object({ id: z.string() }), effect: 'read' as const } };
  }
  async open() {}
  async close() {}
  async execute(operation: string, input: unknown) {
    calls.push({ adapter: this.config.name, operation, input });
    return { found: input };
  }
}

const memory = (name: string, credentials?: string): ConfiguredAdapter =>
  configureAdapter(MemoryDatabase, { name, ...(credentials !== undefined ? { credentials } : {}) });

@DataContext('crm')
class Crm {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  @Operation({ input: z.object({ id: z.string() }), permissions: ['crm:read'] })
  find(input: { id: string }) {
    return this.db.execute('find', input);
  }

  @Operation({ input: z.object({}), permissions: ['crm:read'] })
  unlisted() {
    return this.db.execute('dropTable', {});
  }

  @Operation({ input: z.object({}), permissions: ['crm:read'] })
  badAdapterInput() {
    return this.db.execute('find', { id: 42 });
  }

  @Operation({ input: z.object({ id: z.string() }), permissions: ['crm:read'] })
  async twice(input: { id: string }) {
    // A call through `this` is part of the outer operation.
    return [await this.find(input), await this.find(input)];
  }
}

const RUN = 'run_01JD3Q0000000000000000000' as RunId;

function scope(overrides: Partial<CallScope> = {}): CallScope {
  return {
    tool: 'lookup',
    effect: 'read',
    caller: sessionCaller(ALICE),
    runId: RUN,
    accountId: ALICE,
    signal: new AbortController().signal,
    idempotencyKey: `${RUN}:step:lookup`,
    ...overrides,
  };
}

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ZelkovaError && error.code === 'invalid_input') return error.details?.problems as string[];
    throw error;
  }
  throw new Error('No problem was found.');
}

async function setup(appRoles: string[] = ['analyst']) {
  const adapters = defineAdapters({ 'crm-db': memory('crm-db') });
  const contexts = defineContexts([Crm], { adapters });
  const roles = new FakeRoles();
  roles.set(ALICE, { appRoles });
  const { access, entries } = await startAccess(
    { roles: { analyst: ['crm:read'] }, declared: contexts.declared(), bindings: adapters.bindings() },
    roles,
  );
  const data = createData({ contexts, access });
  const call = (ref: string, input: unknown, s: CallScope = scope()) => access.scope(() => withCallScope(s, () => data.call(ref, input)));
  return { access, data, contexts, entries, call };
}

describe('defineAdapters', () => {
  it('makes one binding for each adapter, with the secret connection.<credentials>', () => {
    const registry = defineAdapters({ 'crm-db': memory('crm-db', 'crm-db'), cache: memory('cache') });
    expect(registry.bindings().map((b) => [b.adapter, b.kind, b.secret])).toEqual([
      ['crm-db', 'memory', 'connection.crm-db'],
      ['cache', 'memory', null],
    ]);
    expect(registry.get('crm-db')).toEqual({ name: 'crm-db', kind: 'database', system: 'memory', secret: 'connection.crm-db' });
  });

  it('describes an adapter from its open instance, or from a new instance for an unavailable adapter', () => {
    const binding = defineAdapters({ 'crm-db': memory('crm-db') }).bindings()[0]!;
    const operations = [{ name: 'find', effect: 'read', statement: null }];
    const plain = binding.describe?.(undefined);
    // An adapter without the optional method `describe` gives no source.
    expect(plain).toMatchObject({ type: 'database', source: null });
    expect(plain?.operations).toEqual(expect.arrayContaining(operations));

    const open = Object.assign(new MemoryDatabase({ name: 'crm-db' }), {
      describe: () => ({ source: [{ name: 'Host', value: 'db.internal' }], statements: { find: 'select 1' } }),
    });
    const described = binding.describe?.(open);
    expect(described).toMatchObject({ type: 'database', source: [{ name: 'Host', value: 'db.internal' }] });
    expect(described?.operations).toEqual(expect.arrayContaining([{ name: 'find', effect: 'read', statement: 'select 1' }]));
  });

  it('describes a storage adapter with no operations', () => {
    const binding = defineAdapters({ nas: FileSystemAdapter.configure({ mount: '/mnt/nas' }) }).bindings()[0]!;
    expect(binding.describe?.(undefined)).toEqual({ type: 'storage', source: [{ name: 'Mount', value: '/mnt/nas' }], operations: null });
  });

  it('gives each decorated class a static configure method', () => {
    const configured = (MemoryDatabase as unknown as { configure(c: unknown): ConfiguredAdapter }).configure({ name: 'x' });
    expect(configured).toEqual({ adapter: MemoryDatabase, config: { name: 'x' } });
  });

  it('refuses an invalid name, a class with no decorator and invalid credentials, and lists each problem', () => {
    class Plain {}
    expect(
      problemsOf(() =>
        defineAdapters({
          'Bad Name': memory('x'),
          plain: { adapter: Plain as never, config: {} },
          bad: memory('bad', 'No Good'),
        }),
      ),
    ).toEqual([
      'The adapter name "Bad Name" does not match ^[a-z][a-z0-9_-]{0,62}$.',
      'The adapter "plain" has a class with no @DatabaseAdapter or @StorageAdapter decorator.',
      'The adapter "bad" has credentials that are not a valid secret name.',
    ]);
  });

  it('fails to open an adapter that lists an operation with no input schema', async () => {
    const registry = defineAdapters({
      broken: configureAdapter(MemoryDatabase, { name: 'broken', operations: { find: { effect: 'read' } as never } }),
    });
    await expect(registry.bindings()[0]!.open(null)).rejects.toMatchObject({ code: 'internal' });
  });
});

describe('defineContexts', () => {
  const adapters = defineAdapters({ 'crm-db': memory('crm-db') });

  it('declares the permissions of each operation', () => {
    const contexts = defineContexts([Crm], { adapters });
    expect(contexts.declared().all().get('crm:read')).toEqual([
      'operation:crm.find',
      'operation:crm.unlisted',
      'operation:crm.badAdapterInput',
      'operation:crm.twice',
    ]);
    expect(contexts.operation('crm.find')).toMatchObject({ context: 'crm', effect: 'read', onSourceFailure: 'fail' });
    expect(contexts.operation('crm.nothing')).toBeUndefined();
  });

  it('refuses an unknown adapter, an operation with no input schema, a parameter with no @DataSource and a repeated name', () => {
    @DataContext('crm')
    class Broken {
      constructor(@DataSource('warehouse') readonly db: DataAdapterClient, readonly other: unknown) {}

      @Operation({ permissions: ['crm:read'] } as never)
      find() {}

      @Operation({ input: z.object({}), permissions: ['crm read' as never], effect: 'delete' as never })
      remove() {}
    }
    expect(problemsOf(() => defineContexts([Crm, Broken], { adapters }))).toEqual([
      'Two contexts have the name "crm".',
      'The context "crm" uses the adapter "warehouse", which the application module does not register.',
      'The context "crm" has a constructor parameter 1 with no @DataSource. A context can inject only adapter clients.',
      'The operation "crm.find" has no input schema. Give each @Operation a zod input schema.',
      'The operation "crm.remove" declares the permission "crm read", which is not <namespace>:<action>.',
      'The operation "crm.remove" has the effect "delete". Use read or write.',
    ]);
  });

  it('refuses a class with no @DataContext, a restriction to a model that is not registered and a restriction without models', () => {
    class Plain {}
    @DataContext('hr', { restricted: { models: ['private', 'eu'] } })
    class Hr {}
    @DataContext('legal', { restricted: {} } as never)
    class Legal {}
    expect(problemsOf(() => defineContexts([Plain, Hr, Legal], { adapters, models: ['default', 'eu'] }))).toEqual([
      'The class "Plain" has no @DataContext decorator.',
      'The context "hr" approves the model "private", which the LLM provider does not register.',
      'The context "legal" sets "restricted" without a list of model names in "models".',
    ]);
  });

  it('keeps the models of a restricted context sorted and without repeats, and null for a context that is not restricted', () => {
    @DataContext('hr', { restricted: { models: ['private', 'eu', 'private'] } })
    class Hr {}
    const reports = fileContext('reports', {
      routes: { '': 'files' },
      writeTo: 'files',
      permissions: { read: 'reports:read', write: 'reports:write' },
      restricted: { models: ['eu'] },
    });
    const registry = defineContexts([Hr, Crm, reports], {
      adapters: defineAdapters({ 'crm-db': memory('crm-db'), files: configureAdapter(MemoryStorageAdapter, {}) }),
      models: ['private', 'eu'],
    });
    expect(registry.get('hr')!.restrictedModels).toEqual(['eu', 'private']);
    expect(registry.get('reports')!.restrictedModels).toEqual(['eu']);
    expect(registry.get('crm')!.restrictedModels).toBeNull();
  });

  it('applies the placement rule: @DataSource outside a @DataContext constructor fails startup', () => {
    @DataContext('sales')
    class Sales {
      @Operation({ input: z.object({}), permissions: ['crm:read'] })
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the test needs the parameters, not their values.
      find(_input: object, @DataSource('crm-db') _db?: DataAdapterClient) {}
    }
    class Report {
      constructor(@DataSource('crm-db') readonly db: DataAdapterClient) {}
    }
    expect(problemsOf(() => defineContexts([Sales], { adapters, others: [Report] }))).toEqual([
      'The context "sales" has @DataSource(\'crm-db\') on a parameter of the method "find". Use @DataSource only in a constructor.',
      'The class "Report" uses @DataSource(\'crm-db\'), but it is not a data context. Use @DataSource only in a @DataContext constructor.',
    ]);
  });
});

describe('the operation proxy', () => {
  it('calls the operation with the adapter of the context', async () => {
    const { call } = await setup();
    calls.length = 0;
    expect(await call('crm.find', { id: 'c1' })).toEqual({ found: { id: 'c1' } });
    expect(calls).toEqual([{ adapter: 'crm-db', operation: 'find', input: { id: 'c1' } }]);
  });

  it('throws internal outside the call scope of a tool', async () => {
    const { access, data } = await setup();
    calls.length = 0;
    const error = await rejection(access.scope(() => data.call('crm.find', { id: 'c1' })));
    expect(error.code).toBe('internal');
    expect(calls).toEqual([]);
  });

  it('refuses an input that fails the schema with invalid_input', async () => {
    const { call } = await setup();
    expect((await rejection(call('crm.find', { id: 7 }))).code).toBe('invalid_input');
  });

  it('checks the permission of the operation through access management', async () => {
    const { call, entries } = await setup([]);
    calls.length = 0;
    const error = await rejection(call('crm.find', { id: 'c1' }));
    expect(error.code).toBe('permission_denied');
    expect(calls).toEqual([]);
    expect(entries[0]).toMatchObject({ kind: 'access.denied', name: 'operation:crm.find' });
  });

  it('does not check a call through this again', async () => {
    const { call, entries } = await setup();
    expect(await call('crm.twice', { id: 'c1' })).toEqual([{ found: { id: 'c1' } }, { found: { id: 'c1' } }]);
    expect(entries).toEqual([]);
  });

  it('throws internal for an adapter operation that the adapter does not list, and sends nothing', async () => {
    const { call } = await setup();
    calls.length = 0;
    const error = await rejection(call('crm.unlisted', {}));
    expect(error.code).toBe('internal');
    expect(error.details).toEqual({ adapter: 'crm-db', operation: 'dropTable' });
    expect(calls).toEqual([]);
  });

  it('validates the input of the adapter operation', async () => {
    const { call } = await setup();
    calls.length = 0;
    expect((await rejection(call('crm.badAdapterInput', {}))).code).toBe('invalid_input');
    expect(calls).toEqual([]);
  });

  it('refuses a call of the proxy from inside an operation: a context may not call another context', async () => {
    const adapters = defineAdapters({ 'crm-db': memory('crm-db') });
    const holder: { other?: { find(input: unknown): Promise<unknown> } } = {};
    @DataContext('outer')
    class Outer {
      @Operation({ input: z.object({}), permissions: ['crm:read'] })
      async reach() {
        return holder.other!.find({ id: 'c1' });
      }
    }
    const contexts = defineContexts([Crm, Outer], { adapters });
    const roles = new FakeRoles();
    roles.set(ALICE, { appRoles: ['analyst'] });
    const { access } = await startAccess({ roles: { analyst: ['crm:read'] }, declared: contexts.declared(), bindings: adapters.bindings() }, roles);
    const data = createData({ contexts, access });
    holder.other = data.context('crm');
    const error = await rejection(access.scope(() => withCallScope(scope(), () => data.call('outer.reach', {}))));
    expect(error.code).toBe('internal');
  });

  describe('a restricted context', () => {
    @DataContext('hr', { restricted: { models: ['private'] } })
    class Hr {
      constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}
      @Operation({ input: z.object({ id: z.string() }), permissions: ['crm:read'] })
      find(input: { id: string }) {
        return this.db.execute('find', input);
      }
      @Operation({ input: z.object({}), permissions: ['crm:read'] })
      async fail() {
        await this.db.execute('find', { id: 'c1' });
        throw new ZelkovaError('not_found', 'No such person.');
      }
    }

    async function restricted(restrictModels?: (context: string, models: readonly string[]) => Promise<void>) {
      const adapters = defineAdapters({ 'crm-db': memory('crm-db') });
      const contexts = defineContexts([Hr], { adapters, models: ['private'] });
      const roles = new FakeRoles();
      roles.set(ALICE, { appRoles: ['analyst'] });
      const { access } = await startAccess({ roles: { analyst: ['crm:read'] }, declared: contexts.declared(), bindings: adapters.bindings() }, roles);
      const data = createData({ contexts, access, ...(restrictModels !== undefined ? { restrictModels } : {}) });
      return (ref: string, input: unknown) => access.scope(() => withCallScope(scope(), () => data.call(ref, input)));
    }

    it('commits the restriction before the operation returns', async () => {
      const events: string[] = [];
      const call = await restricted(async (context, models) => {
        events.push(`restrict ${context} ${models.join(',')}`);
      });
      await call('hr.find', { id: 'c1' }).then(() => events.push('returned'));
      expect(events).toEqual(['restrict hr private', 'returned']);
    });

    it('commits the restriction also when the operation fails after it read data', async () => {
      const restrictions: Array<readonly string[]> = [];
      const call = await restricted(async (_context, models) => {
        restrictions.push(models);
      });
      expect((await rejection(call('hr.fail', {}))).code).toBe('not_found');
      expect(restrictions).toEqual([['private']]);
    });

    it('throws internal without the hook, and no adapter is touched', async () => {
      const call = await restricted();
      calls.length = 0;
      expect((await rejection(call('hr.find', { id: 'c1' }))).code).toBe('internal');
      expect(calls).toEqual([]);
    });
  });

  it('a method that is not an operation cannot use its data client, and no adapter is touched', async () => {
    @DataContext('notes')
    class Notes {
      constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}
      @Operation({ input: z.object({}), permissions: ['crm:read'] })
      async noop() {
        return null;
      }
      helper() {
        return this.db.execute('find', { id: 'c1' });
      }
    }
    const adapters = defineAdapters({ 'crm-db': memory('crm-db') });
    const contexts = defineContexts([Notes], { adapters });
    const { access } = await startAccess({ roles: { analyst: ['crm:read'] }, declared: contexts.declared(), bindings: adapters.bindings() });
    const data = createData({ contexts, access });
    calls.length = 0;
    const notes = data.context<Notes>('notes');
    const error = await rejection(access.scope(() => withCallScope(scope(), () => notes.helper())));
    expect(error.code).toBe('internal');
    expect(calls).toEqual([]);
  });
});
