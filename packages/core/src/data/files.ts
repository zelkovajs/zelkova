import { z } from 'zod';

import { ZelkovaError } from '../contracts/index.js';
import type { Permission } from '../contracts/index.js';

import type { FileInfo, FileObject } from './adapters.js';
import { DataContext, DataSource, Operation } from './contexts.js';
import type { ContextClass, FileAdapterClient } from './contexts.js';

// `fileContext` follows SPECS.md, section "Tools, data contexts, and adapters", part
// "2. Public interface", file `contexts.ts`. The spec gives the return type
// `ContextDefinition`. Here `fileContext` returns a `@DataContext` class with four
// operations: get, put, list and delete. So the registry, the operation proxy, access
// management and `fromOperation` treat it as each other context. The path checks
// follow part "4. Behavior", paragraph "Paths".

/** The longest path, in UTF-8 bytes. */
export const MAX_PATH_BYTES = 1024;

// The C0 controls, DEL and the C1 controls.
// eslint-disable-next-line no-control-regex -- the check looks for control characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The problem of a path, or `null` for a valid path. */
export function pathProblem(path: unknown): string | null {
  if (typeof path !== 'string') return 'A path must be a string.';
  if (path.length === 0) return 'A path must not be empty.';
  if (path.startsWith('/')) return `The path "${path}" starts with "/". Use a relative path.`;
  if (CONTROL.test(path)) return 'The path has a control character.';
  if (path.normalize('NFC') !== path) return `The path "${path}" is not in Unicode NFC form.`;
  if (Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES) return `The path has more than ${MAX_PATH_BYTES} bytes.`;
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return `The path "${path}" has the segment "${segment}". A path must not have an empty, "." or ".." segment.`;
    }
  }
  return null;
}

/**
 * The problem of a prefix, or `null` for a valid prefix. A prefix is empty, or a
 * valid path, or a valid path and a final "/".
 */
export function prefixProblem(prefix: unknown): string | null {
  if (typeof prefix !== 'string') return 'A prefix must be a string.';
  if (prefix === '') return null;
  return pathProblem(prefix.endsWith('/') ? prefix.slice(0, -1) : prefix);
}

/**
 * Checks a path before a storage adapter sees it.
 * @throws {ZelkovaError} `invalid_input` if the path fails a check.
 */
export function checkPath(path: unknown): asserts path is string {
  const problem = pathProblem(path);
  if (problem !== null) throw new ZelkovaError('invalid_input', problem, { path: typeof path === 'string' ? path : null });
}

/**
 * Checks a list prefix before a storage adapter sees it.
 * @throws {ZelkovaError} `invalid_input` if the prefix fails a check.
 */
export function checkPrefix(prefix: unknown): asserts prefix is string {
  const problem = prefixProblem(prefix);
  if (problem !== null) throw new ZelkovaError('invalid_input', problem, { prefix: typeof prefix === 'string' ? prefix : null });
}

export interface FileContextOptions {
  /** Path prefix to storage adapter name. The longest prefix that matches a path selects the adapter. */
  routes: Record<string, string>;
  /** The one adapter that accepts put and delete. */
  writeTo: string;
  permissions: { read: Permission; write: Permission };
  restricted?: { models: readonly string[] };
}

/** One route of a file context. */
export interface FileRoute {
  prefix: string;
  adapter: string;
}

/** What `fileContext` records on its class. The startup checks read it. */
export interface FileContextMeta {
  /** The routes, the longest prefix first. */
  routes: readonly FileRoute[];
  writeTo: unknown;
  /** The value of `options.routes`, for the startup checks. */
  rawRoutes: unknown;
}

const FILE_CONTEXTS = new WeakMap<object, FileContextMeta>();

/** What `fileContext` recorded on a class, or `undefined` for each other class. */
export function fileContextOf(target: object): FileContextMeta | undefined {
  return FILE_CONTEXTS.get(target);
}

/** The route of a path or a prefix: the longest route prefix that it starts with. */
export function routeOf(routes: readonly FileRoute[], path: string): FileRoute | undefined {
  return routes.find((route) => path.startsWith(route.prefix));
}

const PATH_INPUT = z.object({ path: z.string() });
const PUT_INPUT = z.object({
  path: z.string(),
  body: z.union([z.string(), z.instanceof(Uint8Array)]),
  contentType: z.string().optional(),
});
const LIST_INPUT = z.object({
  prefix: z.string(),
  cursor: z.string().optional(),
  limit: z.number().int().positive().optional(),
});

/**
 * A context that only routes files by path. Its operations are get, put, list and
 * delete. `get` and `list` need `permissions.read` and are reads. `put` and `delete`
 * need `permissions.write`, are writes, and work only on a path that routes to
 * `writeTo`. The startup checks check the routes and `writeTo`.
 */
export function fileContext(name: string, options: FileContextOptions): ContextClass {
  const rawRoutes: unknown = options?.routes;
  const entries: FileRoute[] =
    typeof rawRoutes === 'object' && rawRoutes !== null
      ? Object.entries(rawRoutes as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([prefix, adapter]) => ({ prefix, adapter }))
      : [];
  const routes = [...entries].sort((a, b) => b.prefix.length - a.prefix.length);
  const adapters = [...new Set(entries.map((route) => route.adapter))];
  const writeTo = options?.writeTo;
  const read = options?.permissions?.read;
  const write = options?.permissions?.write;

  const route = (path: string): FileRoute => {
    const found = routeOf(routes, path);
    if (found === undefined) {
      throw new ZelkovaError('not_found', `No route of the file context "${name}" matches "${path}".`, { context: name, path });
    }
    return found;
  };
  const writable = (path: string): FileRoute => {
    const found = route(path);
    if (found.adapter !== writeTo) {
      throw new ZelkovaError(
        'invalid_input',
        `The route "${found.prefix}" of the file context "${name}" is read-only. Put and delete work only on a route to "${String(writeTo)}".`,
        { context: name, route: found.prefix },
      );
    }
    return found;
  };

  class FileContext {
    readonly #clients: ReadonlyMap<string, FileAdapterClient>;

    constructor(...clients: FileAdapterClient[]) {
      this.#clients = new Map(adapters.map((adapter, index) => [adapter, clients[index]!]));
    }

    get(input: { path: string }): Promise<FileObject | null> {
      checkPath(input.path);
      return this.#clients.get(route(input.path).adapter)!.get(input.path);
    }

    put(input: { path: string; body: string | Uint8Array; contentType?: string }): Promise<FileInfo> {
      checkPath(input.path);
      const client = this.#clients.get(writable(input.path).adapter)!;
      return client.put(input.path, input.body, input.contentType !== undefined ? { contentType: input.contentType } : {});
    }

    async list(input: { prefix: string; cursor?: string; limit?: number }): Promise<{ items: FileInfo[]; next?: string }> {
      checkPrefix(input.prefix);
      const own = route(input.prefix);
      const options: { cursor?: string; limit?: number } = {};
      if (input.cursor !== undefined) options.cursor = input.cursor;
      if (input.limit !== undefined) options.limit = input.limit;
      const page = await this.#clients.get(own.adapter)!.list(input.prefix, options);
      // A path that routes to another adapter belongs to that adapter, so the page leaves it out.
      const items = page.items.filter((item) => routeOf(routes, item.path)?.adapter === own.adapter);
      return page.next !== undefined ? { items, next: page.next } : { items };
    }

    delete(input: { path: string }): Promise<void> {
      checkPath(input.path);
      return this.#clients.get(writable(input.path).adapter)!.delete(input.path);
    }
  }
  Object.defineProperty(FileContext, 'name', { value: `FileContext(${name})` });

  const operation = (method: string, options: Parameters<typeof Operation>[0]) => {
    Operation(options)(FileContext.prototype, method, Object.getOwnPropertyDescriptor(FileContext.prototype, method)!);
  };
  operation('get', { input: PATH_INPUT, permissions: [read], effect: 'read' });
  operation('put', { input: PUT_INPUT, permissions: [write], effect: 'write' });
  operation('list', { input: LIST_INPUT, permissions: [read], effect: 'read' });
  operation('delete', { input: PATH_INPUT, permissions: [write], effect: 'write' });
  adapters.forEach((adapter, index) => DataSource(adapter)(FileContext, undefined, index));
  DataContext(name, options?.restricted !== undefined ? ({ restricted: options.restricted } as object) : {})(FileContext);
  FILE_CONTEXTS.set(FileContext, { routes, writeTo, rawRoutes });
  return FileContext;
}
