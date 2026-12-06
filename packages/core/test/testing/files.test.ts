import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Workflow, fileContext, fromOperation } from '../../src/index.js';
import { StorageAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { WorkflowContext } from '../../src/index.js';
import type { AdapterCallContext, FileInfo, FileObject } from '@zelkovajs/adapter-kit/contracts';

import { createTestingModule, fakeFileContext, storageAdapterConformance } from '../../src/testing/index.js';
import type { TestingModule, TestingOptions } from '../../src/testing/index.js';
import { MemoryStorageAdapter } from '../../src/testing/memory-storage.js';
import type { MemoryStorageConfig } from '../../src/testing/memory-storage.js';

// The in-memory storage adapter passes the storage conformance suite.
storageAdapterConformance(async () => new MemoryStorageAdapter({ credential: 'good' }), {
  credential: 'good',
  rejectedCredential: 'bad',
});

/** Each call that reached a storage adapter of this file. */
const reached: Array<{ adapter: string; method: string; path: string }> = [];

/** A memory storage that records each call. */
@StorageAdapter({ kind: 'recording-memory' })
class RecordingStorage extends MemoryStorageAdapter {
  constructor(private readonly own: MemoryStorageConfig & { name: string }) {
    super(own);
  }
  override get(path: string, ctx: AdapterCallContext): Promise<FileObject | null> {
    reached.push({ adapter: this.own.name, method: 'get', path });
    return super.get(path, ctx);
  }
  override put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo> {
    reached.push({ adapter: this.own.name, method: 'put', path });
    return super.put(path, body, options, ctx);
  }
}

// #region file-context
// `archive/` routes to the NAS, which is read-only here. Each other path routes to
// Drive, and Drive takes each put and delete.
const reports = fileContext('reports', {
  routes: { '': 'drive', 'archive/': 'nas' },
  writeTo: 'drive',
  permissions: { read: 'reports:read', write: 'reports:write' },
});
// #endregion file-context

// #region file-tools
const tools = [
  fromOperation('reports.get', { name: 'read_report', description: 'Reads one report file.' }),
  fromOperation('reports.put', { name: 'save_report', description: 'Saves one report file.' }),
  fromOperation('reports.list', { name: 'list_reports', description: 'Lists the report files below a prefix.' }),
];
// #endregion file-tools

@Workflow({
  name: 'save-report',
  description: 'Saves a report, and reads it back.',
  input: z.object({ path: z.string(), body: z.string() }),
  version: 1,
  permissions: ['reports:run'],
})
class SaveReport {
  async run(input: { path: string; body: string }, ctx: WorkflowContext): Promise<unknown> {
    await ctx.step('save', () => ctx.tools.call('save_report', { path: input.path, body: input.body, contentType: 'text/markdown' }));
    return ctx.step('read', async () => {
      const file = (await ctx.tools.call('read_report', { path: input.path })) as FileObject | null;
      return file === null ? null : new TextDecoder().decode(file.body);
    });
  }
}

@Workflow({
  name: 'read-report',
  description: 'Reads a report.',
  input: z.object({ path: z.string() }),
  version: 1,
  permissions: ['reports:run'],
})
class ReadReport {
  async run(input: { path: string }, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('read', async () => {
      const file = (await ctx.tools.call('read_report', { path: input.path })) as FileObject | null;
      return file === null ? null : new TextDecoder().decode(file.body);
    });
  }
}

const modules: TestingModule[] = [];
const caller = { permissions: ['reports:run', 'reports:read', 'reports:write'] as const };

async function testing(options: Partial<TestingOptions>): Promise<TestingModule> {
  const made = await createTestingModule({ workflows: [SaveReport, ReadReport], tools, caller: { permissions: [...caller.permissions] }, ...options });
  modules.push(made);
  return made;
}

afterEach(async () => {
  for (const made of modules.splice(0)) await made.close();
});

describe('a file context', () => {
  const realAdapters = () => ({
    drive: configureAdapter(RecordingStorage, { name: 'drive' }),
    nas: configureAdapter(RecordingStorage, { name: 'nas' }),
  });

  it('writes to writeTo and reads the file back from the same route', async () => {
    const t = await testing({ contexts: { reports }, adapters: realAdapters() });
    reached.length = 0;
    const run = await t.start('save-report', { path: 'monthly/2026-10.md', body: '# October' });
    expect(run.status).toBe('succeeded');
    expect(run.result).toBe('# October');
    expect(reached).toEqual([
      { adapter: 'drive', method: 'put', path: 'monthly/2026-10.md' },
      { adapter: 'drive', method: 'get', path: 'monthly/2026-10.md' },
    ]);
  });

  it('routes a path to the adapter of the longest matching prefix', async () => {
    const t = await testing({ contexts: { reports }, adapters: realAdapters() });
    reached.length = 0;
    const run = await t.start('read-report', { path: 'archive/2020.md' });
    expect(run.status).toBe('succeeded');
    expect(run.result).toBeNull();
    expect(reached).toEqual([{ adapter: 'nas', method: 'get', path: 'archive/2020.md' }]);
  });

  it('tools acceptance 14: a put of archive/x.md fails with invalid_input, and names archive/ as read-only', async () => {
    const t = await testing({ contexts: { reports }, adapters: realAdapters() });
    reached.length = 0;
    const run = await t.start('save-report', { path: 'archive/x.md', body: 'x' });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('invalid_input');
    expect(run.error?.message).toContain('"archive/"');
    expect(run.error?.message).toContain('read-only');
    expect(reached).toEqual([]);
  });

  it('tools acceptance 15: a get of monthly/../secrets.txt fails with invalid_input, and no adapter is called', async () => {
    const t = await testing({ contexts: { reports }, adapters: realAdapters() });
    reached.length = 0;
    const run = await t.start('read-report', { path: 'monthly/../secrets.txt' });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('invalid_input');
    expect(reached).toEqual([]);
  });

  it('gives not_found for a path that no route matches', async () => {
    const narrow = fileContext('reports', {
      routes: { 'monthly/': 'drive', 'archive/': 'nas' },
      writeTo: 'drive',
      permissions: { read: 'reports:read', write: 'reports:write' },
    });
    const t = await testing({ contexts: { reports: narrow }, adapters: realAdapters() });
    reached.length = 0;
    const run = await t.start('read-report', { path: 'other/x.md' });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('not_found');
    expect(reached).toEqual([]);
  });
});

describe('fakeFileContext', () => {
  it('reads back a file that a tool wrote, in a workflow test', async () => {
    // #region fake-file-context
    const files = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
    const t = await createTestingModule({
      workflows: [SaveReport],
      tools,
      contexts: { reports: files },
      caller: { permissions: ['reports:run', 'reports:read', 'reports:write'] },
    });
    const run = await t.start('save-report', { path: 'monthly/2026-10.md', body: '# October' });
    expect(run.result).toBe('# October');
    expect(await files.read('monthly/2026-10.md')).toBe('# October');
    // #endregion fake-file-context
    modules.push(t);
    expect(await files.list('monthly/')).toEqual(['monthly/2026-10.md']);
    await expect(files.read('monthly/../secrets.txt')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(files.list('../')).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('gives a tool the files that the test wrote', async () => {
    const files = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
    await files.write('monthly/2026-09.md', '# September');
    const t = await testing({ contexts: { reports: files } });
    const run = await t.start('read-report', { path: 'monthly/2026-09.md' });
    expect(run.result).toBe('# September');
  });

  it('applies the permissions of the context', async () => {
    const files = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
    const t = await testing({ contexts: { reports: files } });
    const run = await t.start('save-report', { path: 'a.md', body: 'a' }, { as: { permissions: ['reports:run', 'reports:read'] } });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('permission_denied');
    expect(await files.read('a.md')).toBeNull();
  });
});
