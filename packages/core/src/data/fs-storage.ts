import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { BigIntStats, Dirent } from 'node:fs';
import { access, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { ZelkovaError } from '../contracts/index.js';

import { StorageAdapter } from './adapters.js';
import type { AdapterCallContext, AdapterDescription, ConfiguredAdapter, FileAdapter, FileInfo, FileObject } from './adapters.js';
import { pathProblem } from '@zelkovajs/adapter-kit/contracts';

// The file system adapter has no third-party dependency, so it is part of
// `@zelkovajs/core`, not a package `@zelkovajs/adapter-fs` (issue #231).

/** The configuration of `FileSystemAdapter`. */
export interface FileSystemConfig {
  /** The absolute directory that holds the files, for example a NAS mount. */
  mount: string;
}

/**
 * The start of the name of each temporary file. `put` writes a temporary file with this
 * name in the folder of the target, and then renames it. `list` does not show these
 * files, and a path with such a name fails with `invalid_input`.
 */
export const FS_TEMP_PREFIX = '.zelkova-tmp-';

/** The error codes of the system that tell that the storage is not available now. */
const UNAVAILABLE = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'ESTALE',
  'ENOTCONN',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'ENODEV',
  'ENXIO',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EBUSY',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
]);

/** The error codes of the system that tell that a file and a folder have the same path. */
const CONFLICT = new Set(['EISDIR', 'ENOTDIR', 'EEXIST', 'ENOTEMPTY']);

/**
 * A storage adapter that keeps its files in a directory of the local file system, for
 * example a NAS mount.
 *
 * The adapter resolves each path below `mount`. If a path leaves the mount after the
 * symbolic links resolve, the call fails with `invalid_input`. `put` writes a temporary
 * file and renames it, so a reader sees the old file or the new file, never a part of
 * one. If the mount is missing, is not a directory or is not readable, each call fails
 * with `source_unavailable`.
 *
 * The file system keeps no content type, so `contentType` is always `null`.
 */
@StorageAdapter({ kind: 'fs' })
export class FileSystemAdapter implements FileAdapter {
  /** Added by `@StorageAdapter`. Returns the adapter for the `adapters` of the application module. */
  declare static configure: (config: FileSystemConfig) => ConfiguredAdapter;

  readonly #mount: string;

  /** @throws {ZelkovaError} `invalid_input` if `mount` is not an absolute path. */
  constructor(config: FileSystemConfig) {
    const mount: unknown = config?.mount;
    if (typeof mount !== 'string' || mount === '' || !isAbsolute(mount)) {
      throw new ZelkovaError('invalid_input', 'The file system adapter needs "mount", an absolute directory.', {
        setting: 'mount',
      });
    }
    this.#mount = resolve(mount);
  }

  /**
   * The adapter needs no credential. `open` does not check the mount. If the mount is
   * not available, each call fails with `source_unavailable` until the mount returns.
   */
  async open(credential: string | null): Promise<void> {
    void credential;
  }

  describe(): AdapterDescription {
    return { source: [{ name: 'Mount', value: this.#mount }] };
  }

  async close(): Promise<void> {}

  async get(path: string, ctx: AdapterCallContext): Promise<FileObject | null> {
    stopIfAborted(ctx);
    checkName(path);
    const root = await this.#root();
    const target = await this.#locate(root, path);
    let handle: FileHandle;
    try {
      handle = await open(target, 'r');
    } catch (error) {
      if (isCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP')) return null;
      throw this.#failure(error, ctx);
    }
    try {
      // The handle holds one file. A rename by a `put` at the same time does not change it.
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) return null;
      const body = new Uint8Array(await handle.readFile({ signal: ctx.signal }));
      return { ...infoOf(path, stats), size: body.byteLength, body };
    } catch (error) {
      if (isCode(error, 'EISDIR')) return null;
      throw this.#failure(error, ctx);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async put(path: string, body: Uint8Array, _options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo> {
    stopIfAborted(ctx);
    checkName(path);
    const root = await this.#root();
    const target = await this.#locate(root, path);
    let folder: string;
    try {
      await mkdir(dirname(target), { recursive: true });
      // The new folders are below a folder in the mount. A check of the real path
      // also catches a symbolic link that changed after `#locate`.
      folder = await realpath(dirname(target));
    } catch (error) {
      throw this.#failure(error, ctx);
    }
    this.#inside(root, folder, path);

    const temp = join(folder, `${FS_TEMP_PREFIX}${randomUUID()}`);
    let stats: BigIntStats;
    try {
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(body, { signal: ctx.signal });
        await handle.sync();
        stats = await handle.stat({ bigint: true });
      } finally {
        await handle.close();
      }
      stopIfAborted(ctx);
      await rename(temp, join(folder, basename(target)));
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw this.#failure(error, ctx);
    }
    return infoOf(path, stats);
  }

  async list(prefix: string, options: { cursor?: string; limit: number }, ctx: AdapterCallContext): Promise<{ items: FileInfo[]; next?: string }> {
    stopIfAborted(ctx);
    const root = await this.#root();
    // The folder part of the prefix. A prefix is plain text, so `a/b` matches `a/b.txt` and `a/b/c.txt`.
    const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    let folder = root;
    if (base !== '') {
      try {
        folder = await realpath(join(root, ...base.slice(0, -1).split('/')));
      } catch (error) {
        if (isCode(error, 'ENOENT', 'ENOTDIR')) return { items: [] };
        throw this.#failure(error, ctx);
      }
      this.#inside(root, folder, prefix);
    }

    // Each file below the prefix after the cursor, with its real path.
    const found: Array<{ path: string; real: string }> = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      stopIfAborted(ctx);
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (isCode(error, 'ENOENT', 'ENOTDIR')) return;
        throw this.#failure(error, ctx);
      }
      for (const entry of entries) {
        if (entry.name.startsWith(FS_TEMP_PREFIX)) continue;
        const path = `${rel}${entry.name}`;
        // A name that fails the path checks cannot reach `get`, so the list leaves it out.
        if (pathProblem(path) !== null) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (`${path}/`.startsWith(prefix) || prefix.startsWith(`${path}/`)) await walk(full, `${path}/`);
          continue;
        }
        if (!path.startsWith(prefix) || (options.cursor !== undefined && path <= options.cursor)) continue;
        if (entry.isFile()) {
          found.push({ path, real: full });
        } else if (entry.isSymbolicLink()) {
          // The list shows a symbolic link to a file in the mount. It does not enter a
          // symbolic link to a folder, so a loop of links cannot stop the list.
          const real = await realpath(full).catch(() => null);
          if (real === null || !isInside(root, real)) continue;
          const stats = await stat(real).catch(() => null);
          if (stats?.isFile() === true) found.push({ path, real });
        }
      }
    };
    await walk(folder, base);

    // Code-unit order, as the cursor is the last path of the previous page.
    found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const page = found.slice(0, options.limit);
    const items: FileInfo[] = [];
    for (const { path, real } of page) {
      stopIfAborted(ctx);
      const stats = await stat(real, { bigint: true }).catch(() => null);
      // A file that a delete removed after the walk is not in the page.
      if (stats?.isFile() === true) items.push(infoOf(path, stats));
    }
    return found.length > page.length ? { items, next: page.at(-1)!.path } : { items };
  }

  async delete(path: string, ctx: AdapterCallContext): Promise<void> {
    stopIfAborted(ctx);
    checkName(path);
    const root = await this.#root();
    const target = await this.#locate(root, path);
    try {
      const stats = await stat(target);
      // A folder is not a file, so a delete of a folder path has no effect, as a missing file.
      if (!stats.isFile()) return;
      await unlink(target);
    } catch (error) {
      if (isCode(error, 'ENOENT', 'ENOTDIR')) return;
      throw this.#failure(error, ctx);
    }
  }

  /**
   * The real path of the mount.
   * @throws {ZelkovaError} `source_unavailable` if the mount is missing, is not a directory or is not readable.
   */
  async #root(): Promise<string> {
    try {
      const root = await realpath(this.#mount);
      if (!(await stat(root)).isDirectory()) throw Object.assign(new Error('The mount is not a directory.'), { code: 'ENOTDIR' });
      await access(root, constants.R_OK | constants.X_OK);
      return root;
    } catch (error) {
      throw new ZelkovaError(
        'source_unavailable',
        `The mount "${this.#mount}" of the file system adapter is not available: ${(error as Error).message}`,
        { reason: 'mount_unavailable' },
        { cause: error },
      );
    }
  }

  /**
   * The full path of a file in the mount. The parts of the path that exist have their
   * symbolic links resolved. The parts that do not exist follow them.
   * @throws {ZelkovaError} `invalid_input` if the path leaves the mount.
   */
  async #locate(root: string, path: string): Promise<string> {
    let probe = join(root, ...path.split('/'));
    const missing: string[] = [];
    for (;;) {
      try {
        const real = await realpath(probe);
        this.#inside(root, real, path);
        return join(real, ...missing);
      } catch (error) {
        if (error instanceof ZelkovaError) throw error;
        // The root exists, because `#root` resolved it. So the loop ends at the root at the latest.
        if (!isCode(error, 'ENOENT', 'ENOTDIR') || probe === root) throw this.#failure(error);
        missing.unshift(basename(probe));
        probe = dirname(probe);
      }
    }
  }

  /** @throws {ZelkovaError} `invalid_input` if `real` is not in the mount. */
  #inside(root: string, real: string, path: string): void {
    if (!isInside(root, real)) {
      throw new ZelkovaError('invalid_input', `The path "${path}" leaves the mount of the file system adapter through a symbolic link.`, {
        reason: 'outside_mount',
      });
    }
  }

  /** The contract error of a failed call. */
  #failure(error: unknown, ctx?: AdapterCallContext): ZelkovaError {
    if (error instanceof ZelkovaError) return error;
    if (ctx?.signal.aborted === true || (error as Error | null)?.name === 'AbortError') {
      return new ZelkovaError('cancelled', 'The call stopped, because its signal aborted.', undefined, { cause: error });
    }
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const message = `The file system adapter failed: ${(error as Error | null)?.message ?? String(error)}`;
    if (code !== undefined && UNAVAILABLE.has(code)) {
      return new ZelkovaError('source_unavailable', message, { reason: code }, { cause: error });
    }
    if (code !== undefined && CONFLICT.has(code)) {
      return new ZelkovaError('conflict', `${message}. A file and a folder have the same path.`, { reason: code }, { cause: error });
    }
    if (code === 'ENAMETOOLONG') return new ZelkovaError('invalid_input', message, { reason: code }, { cause: error });
    return new ZelkovaError('internal', message, code !== undefined ? { reason: code } : undefined, { cause: error });
  }
}

/** True if `real` is the root or a path below it. */
function isInside(root: string, real: string): boolean {
  return real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** @throws {ZelkovaError} `invalid_input` if the last part of the path has the name of a temporary file. */
function checkName(path: string): void {
  if (basename(path).startsWith(FS_TEMP_PREFIX)) {
    throw new ZelkovaError('invalid_input', `The file system adapter keeps the names that start with "${FS_TEMP_PREFIX}" for its own temporary files.`, {
      reason: 'reserved_name',
    });
  }
}

function infoOf(path: string, stats: BigIntStats): FileInfo {
  return {
    path,
    size: Number(stats.size),
    contentType: null,
    modifiedAt: new Date(Number(stats.mtimeMs)).toISOString(),
    // A put makes a new file, so the inode changes on each put.
    etag: `${stats.ino.toString(36)}-${stats.mtimeNs.toString(36)}-${stats.size.toString(36)}`,
  };
}

function isCode(error: unknown, ...codes: string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code !== undefined && codes.includes(code);
}

function stopIfAborted(ctx: AdapterCallContext): void {
  if (ctx.signal.aborted) throw new ZelkovaError('cancelled', 'The call stopped, because its signal aborted.');
}
