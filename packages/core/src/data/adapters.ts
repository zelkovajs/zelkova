import type { z } from 'zod';

import { ZelkovaError, isValidName } from '../contracts/index.js';
import type { Timestamp } from '../contracts/index.js';
import type { ConnectionBinding } from '../access/index.js';

import { isZodSchema } from './schema.js';

// The types in this file are copied from SPECS.md, section "Tools, data contexts, and
// adapters", part "2. Public interface", file `adapters.ts`. `FileInfo` and
// `FileObject` come from the file `contexts.ts` of the spec. They are here, because
// `FileAdapter` uses them and `contexts.ts` imports this file. `AdapterKind`,
// `ConfiguredAdapter`, `AdapterClass`, `defineAdapters` and `AdapterRegistry` are
// additions.

export interface AdapterCallContext {
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
}

/** Common to every outbound adapter. Access management calls open and close. */
export interface AdapterLifecycle {
  /** Called with the secret named in the adapter's `credentials`, or null; again on every replacement, on a fresh instance. */
  open(credential: string | null): Promise<void>;
  close(): Promise<void>;
}

export interface AdapterOperation { input: z.ZodTypeAny; output?: z.ZodTypeAny; effect: 'read' | 'write' }

export interface DataAdapter extends AdapterLifecycle {
  operations(): Readonly<Record<string, AdapterOperation>>;
  execute(operation: string, input: unknown, ctx: AdapterCallContext): Promise<unknown>;
}

export interface FileInfo { path: string; size: number; contentType: string | null; modifiedAt: Timestamp; etag: string | null }
export interface FileObject extends FileInfo { body: Uint8Array }

export interface FileAdapter extends AdapterLifecycle {
  get(path: string, ctx: AdapterCallContext): Promise<FileObject | null>;
  put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo>;
  list(prefix: string, options: { cursor?: string; limit: number }, ctx: AdapterCallContext): Promise<{ items: FileInfo[]; next?: string }>;
  delete(path: string, ctx: AdapterCallContext): Promise<void>;
}

/** The kind of system that an adapter reaches: a database or a file storage. */
export type AdapterKind = 'database' | 'storage';

/** A class that `@DatabaseAdapter` or `@StorageAdapter` decorated. Its constructor takes the configuration. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each adapter has its own configuration type.
export type AdapterClass = new (config: any) => DataAdapter | FileAdapter;

/**
 * One adapter of the application module: the class and its configuration. A config
 * with a `credentials` string gets the secret `connection.<credentials>`.
 */
export interface ConfiguredAdapter {
  readonly adapter: AdapterClass;
  readonly config: unknown;
}

interface AdapterMeta {
  kind: AdapterKind;
  /** The value of `options.kind`, for example `postgres`. */
  system: string;
}

const ADAPTERS = new WeakMap<object, AdapterMeta>();

/** Records the kind of an adapter class, and gives the class a static `configure(config)` method. */
function adapterDecorator(kind: AdapterKind, system: string): ClassDecorator {
  return (target) => {
    ADAPTERS.set(target, { kind, system });
    Object.defineProperty(target, 'configure', {
      configurable: true,
      value: (config: unknown): ConfiguredAdapter => ({ adapter: target as unknown as AdapterClass, config }),
    });
  };
}

/**
 * Marks a class as a database adapter. The decorator records the kind and gives the
 * class a static `configure(config)` method, which returns a `ConfiguredAdapter`.
 */
export function DatabaseAdapter(options: { kind: string }): ClassDecorator {
  return adapterDecorator('database', options.kind);
}

/**
 * Marks a class as a storage adapter, which implements `FileAdapter`. The decorator
 * records the kind and gives the class a static `configure(config)` method.
 */
export function StorageAdapter(options: { kind: string }): ClassDecorator {
  return adapterDecorator('storage', options.kind);
}

/** Returns the `ConfiguredAdapter` of an adapter class and its configuration. It has the same effect as `Class.configure(config)`. */
export function configureAdapter<C>(adapter: new (config: C) => DataAdapter | FileAdapter, config: C): ConfiguredAdapter {
  return { adapter, config };
}

/** One adapter after the startup checks. */
export interface AdapterDefinition {
  name: string;
  kind: AdapterKind;
  /** The value of `kind` in the decorator, for example `postgres`. */
  system: string;
  secret: string | null;
}

/** The adapters of the application, by name. */
export interface AdapterRegistry {
  get(name: string): AdapterDefinition | undefined;
  all(): readonly AdapterDefinition[];
  /** One binding for each adapter. Give them to `createAccess` as `bindings`. */
  bindings(): readonly ConnectionBinding[];
}

/**
 * Runs the startup checks for the adapters of SPECS.md, section "Tools, data contexts,
 * and adapters", part "4. Behavior", and makes one `ConnectionBinding` for each adapter.
 * @throws {ZelkovaError} with the code `invalid_input` if a check finds a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export function defineAdapters(adapters: Readonly<Record<string, ConfiguredAdapter>>): AdapterRegistry {
  const problems: string[] = [];
  const byName = new Map<string, AdapterDefinition>();
  const bindings: ConnectionBinding[] = [];

  for (const [name, configured] of Object.entries(adapters)) {
    if (!isValidName(name)) {
      problems.push(`The adapter name "${name}" does not match ^[a-z][a-z0-9_-]{0,62}$.`);
      continue;
    }
    const target = configured?.adapter;
    const meta = typeof target === 'function' ? ADAPTERS.get(target) : undefined;
    if (meta === undefined) {
      problems.push(`The adapter "${name}" has a class with no @DatabaseAdapter or @StorageAdapter decorator.`);
      continue;
    }
    const credentials = (configured.config as { credentials?: unknown } | null | undefined)?.credentials;
    if (credentials !== undefined && (typeof credentials !== 'string' || !isValidName(credentials))) {
      problems.push(`The adapter "${name}" has credentials that are not a valid secret name.`);
      continue;
    }
    const secret = credentials === undefined ? null : `connection.${credentials}`;
    const definition: AdapterDefinition = { name, kind: meta.kind, system: meta.system, secret };
    byName.set(name, definition);
    bindings.push({
      adapter: name,
      kind: meta.system,
      secret,
      async open(credential) {
        const instance = new target(configured.config);
        if (meta.kind === 'database') checkOperations(name, instance as DataAdapter);
        else checkFileMethods(name, instance as FileAdapter);
        await instance.open(credential);
        return instance;
      },
      async close(instance) {
        await (instance as DataAdapter | FileAdapter).close();
      },
    });
  }

  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The adapters have problems:\n- ${problems.join('\n- ')}`, { problems });
  }
  const all = [...byName.values()];
  return {
    get: (name) => byName.get(name),
    all: () => all,
    bindings: () => bindings,
  };
}

/**
 * Checks that the adapter lists each operation with an input schema and an effect.
 * Access management then marks a failed adapter unavailable.
 */
function checkOperations(name: string, instance: DataAdapter): void {
  const operations = instance.operations();
  for (const [operation, spec] of Object.entries(operations)) {
    const valid =
      isZodSchema(spec?.input) &&
      (spec.output === undefined || isZodSchema(spec.output)) &&
      (spec.effect === 'read' || spec.effect === 'write');
    if (!valid) {
      throw new ZelkovaError('internal', `The adapter "${name}" lists the operation "${operation}" with no valid input schema or effect.`, {
        adapter: name,
        operation,
      });
    }
  }
}

/** Checks that a storage adapter has each method of `FileAdapter`. Access management then marks a failed adapter unavailable. */
function checkFileMethods(name: string, instance: FileAdapter): void {
  for (const method of ['get', 'put', 'list', 'delete', 'open', 'close'] as const) {
    if (typeof instance[method] !== 'function') {
      throw new ZelkovaError('internal', `The storage adapter "${name}" has no method "${method}".`, { adapter: name, method });
    }
  }
}
