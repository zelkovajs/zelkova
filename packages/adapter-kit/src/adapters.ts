import type { z } from 'zod';

// The contracts of a database adapter and a storage adapter. `@zelkovajs/core` imports the decorators from here, so `defineAdapters` of the
// core reads the kind that each decorator records.

export interface AdapterCallContext {
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
}

/** Common to every outbound adapter. Access management calls open and close. */
export interface AdapterLifecycle {
  /** Called with the secret named in the adapter's `credentials`, or null; again on every replacement, on a fresh instance. */
  open(credential: string | null): Promise<void>;
  close(): Promise<void>;
  /**
   * The IDs of the migrations that the last check found missing in the database. `/readyz`
   * answers 503 while the list is not empty. An adapter without migrations omits it.
   */
  pendingMigrations?(): readonly string[];
  /**
   * States which source the adapter reaches, for the page of the data source in the
   * console. It must not connect, and it also works before `open`. The console shows each
   * value, so give no credential.
   */
  describe?(): AdapterDescription;
  /**
   * Reads from the source what the account of the adapter can access there, for the same
   * page. The adapter is open. Stop the read when the signal aborts.
   */
  grants?(ctx: Pick<AdapterCallContext, 'signal'>): Promise<readonly AdapterGrant[]>;
}

/** What `describe` returns. */
export interface AdapterDescription {
  /** The source, as names and values in display order, for example `{ name: 'Host', value: 'db.internal' }`. */
  source: ReadonlyArray<{ name: string; value: string }>;
  /** What each operation sends, by operation name, for example its SQL statement. */
  statements?: Readonly<Record<string, string>>;
}

/** One object of the source, for example a table, and what the account of the adapter can do with it. */
export interface AdapterGrant {
  name: string;
  /** The rights in the words of the source, for example `select`. */
  rights: readonly string[];
  /** A limit that the rights do not show, for example row-level security. */
  note?: string;
}

export interface AdapterOperation { input: z.ZodTypeAny; output?: z.ZodTypeAny; effect: 'read' | 'write' }

export interface DataAdapter extends AdapterLifecycle {
  operations(): Readonly<Record<string, AdapterOperation>>;
  execute(operation: string, input: unknown, ctx: AdapterCallContext): Promise<unknown>;
}

/** `modifiedAt` is an ISO 8601 timestamp in UTC. */
export interface FileInfo { path: string; size: number; contentType: string | null; modifiedAt: string; etag: string | null }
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

/** What a decorator records about an adapter class. */
export interface AdapterMeta {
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

/** What `@DatabaseAdapter` or `@StorageAdapter` recorded about a class, or `undefined` for each other class. */
export function adapterMetaOf(target: object): AdapterMeta | undefined {
  return ADAPTERS.get(target);
}

/** Returns the `ConfiguredAdapter` of an adapter class and its configuration. It has the same effect as `Class.configure(config)`. */
export function configureAdapter<C>(adapter: new (config: C) => DataAdapter | FileAdapter, config: C): ConfiguredAdapter {
  return { adapter, config };
}

/** Returns true if the value is a zod schema. */
export function isZodSchema(value: unknown): value is z.ZodType {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as z.ZodType).safeParse === 'function';
}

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
