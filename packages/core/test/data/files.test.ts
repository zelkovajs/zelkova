import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import { problemsOf as problemsOfError } from '../../src/errors.js';
import type { RunId } from '../../src/contracts/index.js';

import { ALICE, FakeRoles, rejection, sessionCaller, startAccess } from '../access/support/fakes.js';
import {
  DataContext,
  DataSource,
  Operation,
  createData,
  defineAdapters,
  defineContexts,
  fileContext,
  prefixProblem,
  resolveDataSettings,
  withCallScope,
} from '../../src/data/index.js';
import { DatabaseAdapter, StorageAdapter, configureAdapter, pathProblem } from '@zelkovajs/adapter-kit/contracts';
import type { CallScope, DataSettingsInput, FileAdapterClient } from '../../src/data/index.js';
import type {
  ConfiguredAdapter,
  DataAdapter,
  FileAdapter,
  FileInfo,
  FileObject,
} from '@zelkovajs/adapter-kit/contracts';

const calls: Array<{ adapter: string; method: string; path: string; limit?: number }> = [];

interface FilesConfig {
  name: string;
  /** Paths to bodies. */
  files?: Record<string, string>;
  /** If it is given, each call fails with this code. */
  failWith?: 'source_unavailable' | 'internal';
}

@StorageAdapter({ kind: 'test-files' })
class TestFiles implements FileAdapter {
  constructor(private readonly config: FilesConfig) {}
  async open() {}
  async close() {}
  #fail(method: string, path: string, limit?: number) {
    calls.push({ adapter: this.config.name, method, path, ...(limit !== undefined ? { limit } : {}) });
    if (this.config.failWith !== undefined) throw new ZelkovaError(this.config.failWith, `${this.config.name} fails.`);
  }
  #info(path: string): FileInfo {
    return { path, size: this.config.files![path]!.length, contentType: null, modifiedAt: '2026-10-01T00:00:00.000Z', etag: null };
  }
  async get(path: string): Promise<FileObject | null> {
    this.#fail('get', path);
    const body = this.config.files?.[path];
    return body === undefined ? null : { ...this.#info(path), body: new TextEncoder().encode(body) };
  }
  async put(path: string, body: Uint8Array): Promise<FileInfo> {
    this.#fail('put', path);
    this.config.files = { ...this.config.files, [path]: new TextDecoder().decode(body) };
    return this.#info(path);
  }
  async list(prefix: string, options: { limit: number }): Promise<{ items: FileInfo[]; next?: string }> {
    this.#fail('list', prefix, options.limit);
    return { items: Object.keys(this.config.files ?? {}).filter((p) => p.startsWith(prefix)).map((p) => this.#info(p)) };
  }
  async delete(path: string): Promise<void> {
    this.#fail('delete', path);
  }
}

@DatabaseAdapter({ kind: 'test-db' })
class TestDb implements DataAdapter {
  operations() {
    return {};
  }
  async open() {}
  async close() {}
  async execute() {
    return null;
  }
}

const files = (name: string, extra: Omit<FilesConfig, 'name'> = {}): ConfiguredAdapter => configureAdapter(TestFiles, { name, ...extra });

const RUN = 'run_01JD3Q0000000000000000000' as RunId;

function scope(overrides: Partial<CallScope> = {}): CallScope {
  return {
    tool: 'save',
    effect: 'action',
    caller: sessionCaller(ALICE),
    runId: RUN,
    accountId: ALICE,
    signal: new AbortController().signal,
    idempotencyKey: `${RUN}:step:save`,
    ...overrides,
  };
}

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    return problemsOfError(error);
  }
  throw new Error('No problem was found.');
}

async function setup(adapterMap: Record<string, ConfiguredAdapter>, classes: Parameters<typeof defineContexts>[0], settings?: DataSettingsInput) {
  const adapters = defineAdapters(adapterMap);
  const contexts = defineContexts(classes, { adapters });
  const roles = new FakeRoles();
  roles.set(ALICE, { appRoles: ['all'] });
  const { access } = await startAccess(
    { roles: { all: [...contexts.declared().all().keys()] }, declared: contexts.declared(), bindings: adapters.bindings() },
    roles,
  );
  const data = createData({ contexts, access, ...(settings !== undefined ? { settings } : {}) });
  const call = (ref: string, input: unknown, s: CallScope = scope()) => access.scope(() => withCallScope(s, () => data.call(ref, input)));
  return { call, contexts };
}

const reports = (routes: Record<string, string> = { '': 'drive', 'archive/': 'nas' }, writeTo = 'drive') =>
  fileContext('reports', { routes, writeTo, permissions: { read: 'reports:read', write: 'reports:write' } });

describe('the path checks', () => {
  it.each(['a.txt', 'monthly/2026-10.md', 'café/x', 'a..b/c', '.hidden', 'x'.repeat(1024)])('accepts %s', (path) => {
    expect(pathProblem(path)).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['/etc/passwd', 'absolute'],
    ['monthly/../secrets.txt', 'a .. segment'],
    ['./a', 'a . segment'],
    ['a//b', 'an empty segment'],
    ['a/', 'a final slash'],
    ['a\u0000b', 'a control character'],
    ['a\nb', 'a new line'],
    ['café', 'not NFC'],
    ['x'.repeat(1025), 'over 1,024 bytes'],
    ['é'.repeat(513), 'over 1,024 bytes in UTF-8'],
  ])('refuses %j: %s', (path) => {
    expect(pathProblem(path)).not.toBeNull();
  });

  it('accepts an empty prefix and a prefix with a final slash', () => {
    expect(prefixProblem('')).toBeNull();
    expect(prefixProblem('archive/')).toBeNull();
    expect(prefixProblem('archive/20')).toBeNull();
    expect(prefixProblem('../')).not.toBeNull();
    expect(prefixProblem('/')).not.toBeNull();
  });
});

describe('the data settings', () => {
  it('fills the defaults of the spec', () => {
    expect(resolveDataSettings()).toEqual({ maxFileBytes: 100 * 1024 * 1024, list: { defaultLimit: 100, maxLimit: 1000 } });
  });

  it('refuses a value that is not a whole number of 1 or more, and a default limit over the most', () => {
    expect(() => resolveDataSettings({ maxFileBytes: 0 })).toThrow('data.maxFileBytes');
    expect(() => resolveDataSettings({ list: { defaultLimit: 2000 } })).toThrow('data.list.defaultLimit');
  });
});

describe('the startup checks of storage adapters and file contexts', () => {
  it('makes a binding for a storage adapter', () => {
    const registry = defineAdapters({ drive: files('drive') });
    expect(registry.get('drive')).toEqual({ name: 'drive', kind: 'storage', system: 'test-files', secret: null });
  });

  it('fails to open a storage adapter that has no list method', async () => {
    @StorageAdapter({ kind: 'broken' })
    class Broken {
      async open() {}
      async close() {}
    }
    const registry = defineAdapters({ broken: { adapter: Broken as never, config: {} } });
    await expect(registry.bindings()[0]!.open(null)).rejects.toMatchObject({ code: 'internal' });
  });

  it('refuses a route to an unknown adapter or a database adapter, and a writeTo that is no route adapter', () => {
    const adapters = defineAdapters({ drive: files('drive'), db: configureAdapter(TestDb, {} as never) });
    expect(problemsOf(() => defineContexts([reports({ '': 'drive', 'db/': 'db', 'nas/': 'nas' }, 'cloud')], { adapters }))).toEqual([
      'The context "reports" routes "db/" to the adapter "db", which is a database adapter. Use a storage adapter.',
      'The context "reports" routes "nas/" to the adapter "nas", which the application module does not register.',
      'The context "reports" writes to "cloud", which is not the adapter of one of its routes.',
    ]);
  });

  it('refuses a file context with no routes, and a route that is not a valid prefix', () => {
    const adapters = defineAdapters({ drive: files('drive') });
    expect(problemsOf(() => defineContexts([reports({}, 'drive')], { adapters }))).toEqual([
      'The context "reports" has no routes. Give a file context one route or more.',
    ]);
    expect(problemsOf(() => defineContexts([reports({ '../': 'drive' })], { adapters }))[0]).toContain('is not a valid prefix');
  });

  it('declares the read and write permissions, with get and list as reads and put and delete as writes', () => {
    const adapters = defineAdapters({ drive: files('drive'), nas: files('nas') });
    const contexts = defineContexts([reports()], { adapters });
    const effects = Object.fromEntries([...contexts.get('reports')!.operations.values()].map((o) => [o.name, [o.effect, o.permissions]]));
    expect(effects).toEqual({
      get: ['read', ['reports:read']],
      put: ['write', ['reports:write']],
      list: ['read', ['reports:read']],
      delete: ['write', ['reports:write']],
    });
    expect(contexts.get('reports')!.adapters).toEqual(['drive', 'nas']);
  });
});

describe('a file context', () => {
  it('lists only the files of the route of the prefix', async () => {
    const { call } = await setup(
      { drive: files('drive', { files: { 'a.md': 'a', 'archive/old.md': 'drive copy' } }), nas: files('nas') },
      [reports()],
    );
    const page = (await call('reports.list', { prefix: '' })) as { items: FileInfo[] };
    expect(page.items.map((item) => item.path)).toEqual(['a.md']);
  });

  it('gives the list the default limit, and caps a larger limit at data.list.maxLimit', async () => {
    const { call } = await setup({ drive: files('drive'), nas: files('nas') }, [reports()], { list: { defaultLimit: 5, maxLimit: 10 } });
    calls.length = 0;
    await call('reports.list', { prefix: 'x/' });
    await call('reports.list', { prefix: 'x/', limit: 50 });
    expect(calls.map((c) => c.limit)).toEqual([5, 10]);
  });

  it('refuses a body over data.maxFileBytes with invalid_input, and calls no adapter', async () => {
    const { call } = await setup({ drive: files('drive'), nas: files('nas') }, [reports()], { maxFileBytes: 4 });
    calls.length = 0;
    const error = await rejection(call('reports.put', { path: 'big.txt', body: '12345' }));
    expect(error.code).toBe('invalid_input');
    expect(calls).toEqual([]);
  });

  it('refuses a delete on a read-only route, and deletes on writeTo', async () => {
    const { call } = await setup({ drive: files('drive'), nas: files('nas') }, [reports()]);
    calls.length = 0;
    expect((await rejection(call('reports.delete', { path: 'archive/x.md' }))).code).toBe('invalid_input');
    await call('reports.delete', { path: 'x.md' });
    expect(calls).toEqual([{ adapter: 'drive', method: 'delete', path: 'x.md' }]);
  });

  it('refuses a put from a read tool with internal', async () => {
    const { call } = await setup({ drive: files('drive'), nas: files('nas') }, [reports()]);
    calls.length = 0;
    const error = await rejection(call('reports.put', { path: 'x.md', body: 'x' }, scope({ tool: 'peek', effect: 'read' })));
    expect(error.code).toBe('internal');
    expect(calls).toEqual([]);
  });
});

@DataContext('contracts')
class Contracts {
  constructor(
    @DataSource('drive') private readonly drive: FileAdapterClient,
    @DataSource('nas') private readonly nas: FileAdapterClient,
  ) {}

  @Operation({ input: z.object({}), permissions: ['contracts:read'], onSourceFailure: 'partial' })
  async contractsFor() {
    const pages = [await this.drive.list('contracts/'), await this.nas.list('contracts/')];
    return pages.flatMap((page) => page.items.map((item) => item.path));
  }

  @Operation({ input: z.object({}), permissions: ['contracts:read'] })
  async strict() {
    return (await this.nas.get('contracts/a.pdf'))?.path ?? null;
  }

  @Operation({ input: z.object({}), permissions: ['contracts:read'] })
  async escape() {
    return this.drive.get('../secrets.txt');
  }
}

describe('a @DataSource on a storage adapter', () => {
  const adapterMap = () => ({
    drive: files('drive', { files: { 'contracts/a.pdf': 'a' } }),
    nas: files('nas', { failWith: 'source_unavailable' }),
  });

  it('tools acceptance 10: a partial operation returns the Drive files with incomplete and the NAS as unavailable', async () => {
    const { call } = await setup(adapterMap(), [Contracts]);
    expect(await call('contracts.contractsFor', {})).toEqual({ value: ['contracts/a.pdf'], incomplete: true, unavailable: ['nas'] });
  });

  it('tools acceptance 11: the same failure in a fail operation is source_unavailable', async () => {
    const { call } = await setup(adapterMap(), [Contracts]);
    const error = await rejection(call('contracts.strict', {}));
    expect(error).toBeInstanceOf(ZelkovaError);
    expect(error.code).toBe('source_unavailable');
  });

  it('checks each path of a client call before the adapter sees it', async () => {
    const { call } = await setup(adapterMap(), [Contracts]);
    calls.length = 0;
    expect((await rejection(call('contracts.escape', {}))).code).toBe('invalid_input');
    expect(calls).toEqual([]);
  });
});
