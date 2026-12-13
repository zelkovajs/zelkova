import { ZelkovaError } from '../contracts/index.js';
import { StorageAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, FileAdapter, FileInfo, FileObject } from '@zelkovajs/adapter-kit/contracts';

/** One file of a `MemoryFiles` store. */
interface StoredFile {
  body: Uint8Array;
  contentType: string | null;
  modifiedAt: string;
  version: number;
}

/** The files of an in-memory storage, by path. Several adapters can share one store. */
export type MemoryFiles = Map<string, StoredFile>;

/** The configuration of `MemoryStorageAdapter`. */
export interface MemoryStorageConfig {
  /** The store. The default is a new empty store. */
  files?: MemoryFiles;
  /** If it is given, `open` accepts only this credential, and refuses each other one with `source_unavailable`. */
  credential?: string;
  /** The clock of `modifiedAt`. The default is the system clock. */
  now?: () => Date;
}

/**
 * A storage adapter that keeps its files in memory. `fakeFileContext` uses it, and its
 * own test runs `storageAdapterConformance` against it. It is not part of the spec.
 */
@StorageAdapter({ kind: 'memory' })
export class MemoryStorageAdapter implements FileAdapter {
  readonly files: MemoryFiles;
  #version = 0;

  constructor(private readonly config: MemoryStorageConfig = {}) {
    this.files = config.files ?? new Map();
  }

  async open(credential: string | null): Promise<void> {
    if (this.config.credential !== undefined && credential !== this.config.credential) {
      throw new ZelkovaError('source_unavailable', 'The memory storage refused the credential.', { reason: 'credential_rejected' });
    }
  }

  async close(): Promise<void> {}

  async get(path: string, ctx: AdapterCallContext): Promise<FileObject | null> {
    stopIfAborted(ctx);
    const file = this.files.get(path);
    return file === undefined ? null : { ...infoOf(path, file), body: file.body.slice() };
  }

  async put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo> {
    stopIfAborted(ctx);
    const file: StoredFile = {
      body: body.slice(),
      contentType: options.contentType ?? null,
      modifiedAt: (this.config.now?.() ?? new Date()).toISOString(),
      version: (this.#version += 1),
    };
    this.files.set(path, file);
    return infoOf(path, file);
  }

  async list(prefix: string, options: { cursor?: string; limit: number }, ctx: AdapterCallContext): Promise<{ items: FileInfo[]; next?: string }> {
    stopIfAborted(ctx);
    // The cursor is the last path of the previous page. The paths are in code-unit order.
    const paths = [...this.files.keys()]
      .filter((path) => path.startsWith(prefix) && (options.cursor === undefined || path > options.cursor))
      .sort();
    const page = paths.slice(0, options.limit);
    const items = page.map((path) => infoOf(path, this.files.get(path)!));
    return paths.length > page.length ? { items, next: page.at(-1)! } : { items };
  }

  async delete(path: string, ctx: AdapterCallContext): Promise<void> {
    stopIfAborted(ctx);
    this.files.delete(path);
  }
}

function infoOf(path: string, file: StoredFile): FileInfo {
  return { path, size: file.body.byteLength, contentType: file.contentType, modifiedAt: file.modifiedAt, etag: `v${file.version}` };
}

function stopIfAborted(ctx: AdapterCallContext): void {
  if (ctx.signal.aborted) throw new ZelkovaError('cancelled', 'The call stopped, because its signal aborted.');
}
