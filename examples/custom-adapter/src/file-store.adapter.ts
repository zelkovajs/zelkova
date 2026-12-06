import { StorageAdapter, ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, ConfiguredAdapter, FileAdapter, FileInfo, FileObject } from '@zelkovajs/adapter-kit/contracts';

import { ServiceClient } from './service.js';
import type { ServiceConfig } from './service.js';

/** The configuration of `FileStoreAdapter`. */
export type FileStoreConfig = ServiceConfig;

// #region adapter
/** A storage adapter for the file store of the example service. */
@StorageAdapter({ kind: 'example-files' })
export class FileStoreAdapter implements FileAdapter {
  /** `@StorageAdapter` adds this method. TypeScript does not see it, so the class declares it. */
  declare static configure: (config: FileStoreConfig) => ConfiguredAdapter;

  #client: ServiceClient | null = null;

  constructor(private readonly config: FileStoreConfig) {}

  async open(credential: string | null): Promise<void> {
    this.#client = await ServiceClient.open(this.config, credential);
  }

  async close(): Promise<void> {
    this.#client = null;
  }
  // #endregion adapter

  // #region methods
  /** Returns the file, or `null` if the file does not exist. */
  async get(path: string, ctx: AdapterCallContext): Promise<FileObject | null> {
    let reply: { response: Response; body: Uint8Array };
    try {
      reply = await this.#open().bytes({ method: 'GET', path: filePath(path) }, ctx);
    } catch (error) {
      if (error instanceof ZelkovaError && error.code === 'not_found') return null;
      throw error;
    }
    const { response, body } = reply;
    return {
      path,
      size: body.byteLength,
      contentType: response.headers.get('content-type'),
      modifiedAt: response.headers.get('x-modified-at') ?? new Date().toISOString(),
      etag: response.headers.get('etag'),
      body,
    };
  }

  /** Writes the file, and replaces a file with the same path. */
  async put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo> {
    const request = { method: 'PUT' as const, path: filePath(path), body, ...(options.contentType !== undefined ? { contentType: options.contentType } : {}) };
    return (await this.#open().json(request, ctx)) as FileInfo;
  }

  /** Returns one page of the files below the prefix. `next` is the cursor of the next page. */
  async list(prefix: string, options: { cursor?: string; limit: number }, ctx: AdapterCallContext): Promise<{ items: FileInfo[]; next?: string }> {
    const query = new URLSearchParams({ prefix, limit: String(options.limit) });
    if (options.cursor !== undefined) query.set('cursor', options.cursor);
    const page = (await this.#open().json({ method: 'GET', path: `/v1/files?${query}` }, ctx)) as { items: FileInfo[]; next?: string | null };
    return page.next == null ? { items: page.items } : { items: page.items, next: page.next };
  }

  /** Deletes the file. A delete of a missing file succeeds. */
  async delete(path: string, ctx: AdapterCallContext): Promise<void> {
    try {
      await this.#open().send({ method: 'DELETE', path: filePath(path) }, ctx);
    } catch (error) {
      if (error instanceof ZelkovaError && error.code === 'not_found') return;
      throw error;
    }
  }
  // #endregion methods

  #open(): ServiceClient {
    if (this.#client === null) throw new ZelkovaError('source_unavailable', 'The file store adapter is not open.');
    return this.#client;
  }
}

/**
 * The URL path of a file. Zelkova checked the path before the call, so it has no
 * empty part, no `.` part and no `..` part. Each part still needs URL encoding.
 */
function filePath(path: string): string {
  return `/v1/files/${path.split('/').map(encodeURIComponent).join('/')}`;
}
