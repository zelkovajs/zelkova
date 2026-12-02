import type { z } from 'zod';

import type { AccountId, Permission, RunId } from '../contracts/index.js';

import type { FileInfo, FileObject } from './adapters.js';

// The types in this file are copied from SPECS.md, section "Tools, data contexts, and
// adapters", part "2. Public interface", file `contexts.ts`. Milestone 1 builds the
// contexts over database adapters. `DataContextOptions.restricted` arrives in
// milestone 5. `FileInfo` and `FileObject` are in `adapters.ts`, and `fileContext` is
// in `files.ts`. `ContextClass`, `contextOf`, `operationsOf` and `dataSourcesOf` are
// additions.

/** The options of a data context. `restricted` arrives in milestone 5. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- the spec gives the interface one field, which a later milestone adds.
export interface DataContextOptions {}

export interface OperationOptions<I extends z.ZodTypeAny, O extends z.ZodTypeAny = z.ZodTypeAny> {
  input: I;
  output?: O;
  permissions: readonly Permission[];
  effect?: 'read' | 'write';          // default 'read'
  onSourceFailure?: 'fail' | 'partial'; // default 'fail'
}

/** The second argument of every operation method. */
export interface OperationContext {
  readonly runId: RunId;
  readonly accountId: AccountId;      // filter by this for row-level rules
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
}

/** What an operation with onSourceFailure: 'partial' returns, complete or not. */
export interface PartialResult<T> { value: T; incomplete: boolean; unavailable: string[] }

/** Clients that @DataSource injects. They hold no adapter: each call goes through the current operation. */
export interface DataAdapterClient { execute<T = unknown>(operation: string, input: unknown): Promise<T> }
export interface FileAdapterClient {
  get(path: string): Promise<FileObject | null>;
  put(path: string, body: Uint8Array | string, options?: { contentType?: string }): Promise<FileInfo>;
  list(prefix: string, options?: { cursor?: string; limit?: number }): Promise<{ items: FileInfo[]; next?: string }>;
  delete(path: string): Promise<void>;
}

/** A class that `@DataContext` decorated. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a context class takes its adapter clients as constructor parameters.
export type ContextClass = abstract new (...args: any[]) => object;

interface ContextMeta {
  name: string;
  options: DataContextOptions;
}

/** One `@DataSource` parameter. `method` is `undefined` for a constructor parameter. */
export interface DataSourceUse {
  adapter: string;
  index: number;
  method: string | symbol | undefined;
}

const CONTEXTS = new WeakMap<object, ContextMeta>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the options keep the schemas of each operation.
const OPERATIONS = new WeakMap<object, Map<string | symbol, OperationOptions<any, any>>>();
const SOURCES = new WeakMap<object, DataSourceUse[]>();

/** Marks a class as a data context. The decorator only records the name and the options. */
export function DataContext(name: string, options: DataContextOptions = {}): ClassDecorator {
  return (target) => {
    CONTEXTS.set(target, { name, options });
  };
}

/** Marks a method of a data context as an operation. The decorator only records the options. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the spec types the options loosely, so each operation keeps its own schemas.
export function Operation(options: OperationOptions<any, any>): MethodDecorator {
  return (target, property) => {
    let map = OPERATIONS.get(target);
    if (map === undefined) {
      map = new Map();
      OPERATIONS.set(target, map);
    }
    map.set(property, options);
  };
}

/**
 * Injects an adapter client. Allowed only in @DataContext constructors. The decorator
 * records each use. The startup checks refuse each use outside a context constructor.
 */
export function DataSource(adapter: string): ParameterDecorator {
  return (target, property, index) => {
    // On a constructor parameter, `target` is the class. On a method parameter, it is the prototype.
    const owner = property === undefined ? target : (target as { constructor: object }).constructor;
    let uses = SOURCES.get(owner);
    if (uses === undefined) {
      uses = [];
      SOURCES.set(owner, uses);
    }
    uses.push({ adapter, index, method: property });
  };
}

/** The name and the options of a class that `@DataContext` decorated, or `undefined`. */
export function contextOf(target: object): ContextMeta | undefined {
  return CONTEXTS.get(target);
}

/** The operations of a context class, by method name. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see `Operation`.
export function operationsOf(target: { prototype: object }): ReadonlyMap<string | symbol, OperationOptions<any, any>> {
  return OPERATIONS.get(target.prototype) ?? new Map();
}

/** Each `@DataSource` use in the class, in its constructor and in its methods. */
export function dataSourcesOf(target: object): readonly DataSourceUse[] {
  return SOURCES.get(target) ?? [];
}
