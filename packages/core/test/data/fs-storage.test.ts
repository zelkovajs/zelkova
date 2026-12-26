import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileSystemAdapter, ZelkovaError, fileContext } from '../../src/index.js';
import type { AdapterCallContext } from '@zelkovajs/adapter-kit/contracts';
import { defineAdapters } from '../../src/data/index.js';
import { storageAdapterConformance } from '../../src/testing/storage.js';

/** The temporary directory of this file. It holds the mount and one folder outside the mount. */
const work = await mkdtemp(join(tmpdir(), 'zelkova-fs-'));
const mount = join(work, 'mount');
const outside = join(work, 'outside');
await mkdir(mount);
await mkdir(outside);
await writeFile(join(outside, 'secret.txt'), 'secret');
// Two symbolic links in the mount that point out of it: one to a file, one to a folder.
await symlink(join(outside, 'secret.txt'), join(mount, 'escape.txt'));
await symlink(outside, join(mount, 'escape'));

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const context = (): AdapterCallContext => ({ signal: new AbortController().signal, idempotencyKey: 'test:call' });
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);

const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ZelkovaError);
  return error as ZelkovaError;
};

// The adapter passes the storage conformance suite on a temporary directory.
storageAdapterConformance(async () => new FileSystemAdapter({ mount }), {
  errors: [
    { name: 'a get through a link out of the mount', call: (adapter, ctx) => adapter.get('escape.txt', ctx), code: 'invalid_input' },
    { name: 'a put through a link out of the mount', call: (adapter, ctx) => adapter.put('escape/new.txt', text('x'), {}, ctx), code: 'invalid_input' },
    {
      name: 'a call on a missing mount',
      call: (_adapter, ctx) => new FileSystemAdapter({ mount: join(work, 'missing') }).get('a.txt', ctx),
      code: 'source_unavailable',
    },
  ],
});

// #region fs-adapter
// The NAS holds the old reports. Each path below `archive/` maps to a file below the mount.
const adapters = {
  nas: FileSystemAdapter.configure({ mount: '/mnt/nas/reports' }),
};
// #endregion fs-adapter

describe('FileSystemAdapter', () => {
  let adapter: FileSystemAdapter;

  beforeAll(async () => {
    adapter = new FileSystemAdapter({ mount });
    await adapter.open(null);
  });

  it('describes its mount', () => {
    expect(new FileSystemAdapter({ mount: '/mnt/nas/reports/' }).describe()).toEqual({ source: [{ name: 'Mount', value: '/mnt/nas/reports' }] });
  });

  it('is a storage adapter that the application module accepts', () => {
    const registry = defineAdapters(adapters);
    expect(registry.get('nas')).toMatchObject({ kind: 'storage', system: 'fs', secret: null });
    expect(() => fileContext('reports', {
      routes: { 'archive/': 'nas' },
      writeTo: 'nas',
      permissions: { read: 'reports:read', write: 'reports:write' },
    })).not.toThrow();
  });

  it('refuses a mount that is not an absolute path', () => {
    for (const config of [{ mount: 'relative/dir' }, { mount: '' }, {}]) {
      expect(() => new FileSystemAdapter(config as { mount: string })).toThrow(ZelkovaError);
    }
  });

  it('maps a path to the file below the mount', async () => {
    await adapter.put('plain/a.txt', text('a'), {}, context());
    await expect(readFile(join(mount, 'plain', 'a.txt'), 'utf8')).resolves.toBe('a');
  });

  it('refuses a symbolic link that points out of the mount, and does not touch the target', async () => {
    for (const call of [
      () => adapter.get('escape.txt', context()),
      () => adapter.put('escape.txt', text('changed'), {}, context()),
      () => adapter.delete('escape.txt', context()),
      () => adapter.get('escape/secret.txt', context()),
      () => adapter.put('escape/new.txt', text('new'), {}, context()),
      () => adapter.put('escape/deep/new.txt', text('new'), {}, context()),
      () => adapter.list('escape/', { limit: 10 }, context()),
    ]) {
      const error = await failure(call());
      expect(error.code).toBe('invalid_input');
      expect(error.details).toEqual({ reason: 'outside_mount' });
    }
    await expect(readFile(join(outside, 'secret.txt'), 'utf8')).resolves.toBe('secret');
    await expect(readdir(outside)).resolves.toEqual(['secret.txt']);
  });

  it('leaves a symbolic link out of the mount out of a list', async () => {
    const page = await adapter.list('', { limit: 1000 }, context());
    const paths = page.items.map((item) => item.path);
    expect(paths).not.toContain('escape.txt');
    expect(paths.some((path) => path.startsWith('escape/'))).toBe(false);
  });

  it('follows a symbolic link that stays in the mount', async () => {
    await adapter.put('linked/target.txt', text('inside'), {}, context());
    await symlink(join(mount, 'linked', 'target.txt'), join(mount, 'linked', 'alias.txt'));
    const file = await adapter.get('linked/alias.txt', context());
    expect(decode(file!.body)).toBe('inside');
    const page = await adapter.list('linked/', { limit: 10 }, context());
    expect(page.items.map((item) => item.path)).toEqual(['linked/alias.txt', 'linked/target.txt']);
  });

  it('gives a reader the old file or the new file during a put, never a part of one', async () => {
    const size = 4 * 1024 * 1024;
    const old = new Uint8Array(size).fill(0x61);
    const next = new Uint8Array(size).fill(0x62);
    await adapter.put('atomic/big.bin', old, {}, context());
    for (let round = 0; round < 5; round += 1) {
      const body = round % 2 === 0 ? next : old;
      const reads: Array<Promise<Uint8Array | undefined>> = [];
      const put = adapter.put('atomic/big.bin', body, {}, context());
      for (let i = 0; i < 20; i += 1) reads.push(adapter.get('atomic/big.bin', context()).then((file) => file?.body));
      await put;
      for (const read of await Promise.all(reads)) {
        expect(read).toBeDefined();
        expect(read!.byteLength).toBe(size);
        const first = read![0];
        expect([0x61, 0x62]).toContain(first);
        expect(read!.every((byte) => byte === first)).toBe(true);
      }
    }
    // No temporary file remains.
    await expect(readdir(join(mount, 'atomic'))).resolves.toEqual(['big.bin']);
  });

  it('refuses the name of a temporary file, and leaves temporary files out of a list', async () => {
    const error = await failure(adapter.put('tmp/.zelkova-tmp-x', text('x'), {}, context()));
    expect(error.code).toBe('invalid_input');
    await mkdir(join(mount, 'tmp'), { recursive: true });
    await writeFile(join(mount, 'tmp', '.zelkova-tmp-left'), 'left');
    await adapter.put('tmp/kept.txt', text('kept'), {}, context());
    const page = await adapter.list('tmp/', { limit: 10 }, context());
    expect(page.items.map((item) => item.path)).toEqual(['tmp/kept.txt']);
  });

  it('gives null for a folder, and conflict for a put on a folder', async () => {
    await adapter.put('folder/inner/a.txt', text('a'), {}, context());
    await expect(adapter.get('folder/inner', context())).resolves.toBeNull();
    await expect(adapter.delete('folder/inner', context())).resolves.toBeUndefined();
    const error = await failure(adapter.put('folder/inner', text('x'), {}, context()));
    expect(error.code).toBe('conflict');
  });

  it('gives a new etag for each put', async () => {
    const first = await adapter.put('etag/a.txt', text('same'), {}, context());
    const second = await adapter.put('etag/a.txt', text('same'), {}, context());
    expect(first.etag).not.toBeNull();
    expect(second.etag).not.toBe(first.etag);
    const file = await adapter.get('etag/a.txt', context());
    expect(file!.etag).toBe(second.etag);
  });

  it('fails each call with source_unavailable when the mount is missing or not a directory', async () => {
    await writeFile(join(work, 'plain-file'), 'x');
    for (const missing of [join(work, 'missing'), join(work, 'plain-file')]) {
      const other = new FileSystemAdapter({ mount: missing });
      await expect(other.open(null)).resolves.toBeUndefined();
      for (const call of [
        () => other.get('a.txt', context()),
        () => other.put('a.txt', text('a'), {}, context()),
        () => other.list('', { limit: 10 }, context()),
        () => other.delete('a.txt', context()),
      ]) {
        const error = await failure(call());
        expect(error.code).toBe('source_unavailable');
        expect(error.details).toEqual({ reason: 'mount_unavailable' });
      }
    }
  });

  // The root user reads each directory, so the test cannot make the mount unreadable.
  it.skipIf(process.getuid?.() === 0)('fails with source_unavailable when the mount is not readable', async () => {
    const locked = join(work, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const error = await failure(new FileSystemAdapter({ mount: locked }).get('a.txt', context()));
      expect(error.code).toBe('source_unavailable');
    } finally {
      await chmod(locked, 0o755);
    }
  });
});
