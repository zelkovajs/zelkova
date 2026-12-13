import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode, Permission } from '../contracts/index.js';
import { DataContext, Operation, checkPath, checkPrefix, contextOf, fileContext, operationsOf } from '../data/index.js';
import { configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { ContextClass, OperationContext } from '../data/index.js';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';

import { MemoryStorageAdapter } from './memory-storage.js';
import type { MemoryFiles } from './memory-storage.js';

/** A class that the operation proxy can make. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a context class takes its adapter clients as constructor parameters.
export type Constructor<T = object> = abstract new (...args: any[]) => T;

/**
 * A data context class that `fakeContext` made. It has the name, the operations and the
 * options of the real class, and the bodies that the test gave. It has no adapters.
 */
export type FakeContext = ContextClass & { readonly fakeOf: ContextClass };

const FAKES = new WeakSet<object>();

/** True if `fakeContext` made the class. */
export function isFakeContext(value: unknown): value is FakeContext {
  return typeof value === 'function' && FAKES.has(value);
}

type OperationBody = (input: unknown, ctx: OperationContext) => unknown;

/**
 * A context with the real class's schemas, permissions, effects and failure policy, and
 * the given bodies. The calls go through the real operation proxy. An operation that the
 * fake does not define throws `internal`, and names the operation.
 * @throws {ZelkovaError} `internal` if the class has no `@DataContext`, or if a body names no operation of the class.
 */
export function fakeContext<C>(context: Constructor<C>, operations: Partial<{ [K in keyof C]: C[K] }>): FakeContext {
  const meta = contextOf(context);
  if (meta === undefined) {
    throw new ZelkovaError('internal', `The class "${context.name}" has no @DataContext decorator, so fakeContext cannot copy it.`);
  }
  const real = operationsOf(context as unknown as { prototype: object });
  const bodies = operations as Record<string, unknown>;
  for (const key of Object.keys(bodies)) {
    if (!real.has(key)) {
      throw new ZelkovaError('internal', `The fake of the context "${meta.name}" defines "${key}", which is not an operation of the class.`, {
        operation: `${meta.name}.${key}`,
      });
    }
  }

  const fake = class {};
  Object.defineProperty(fake, 'name', { value: `Fake${context.name}` });
  Object.defineProperty(fake, 'fakeOf', { value: context });
  const prototype = fake.prototype as Record<string | symbol, unknown>;
  for (const [method, options] of real) {
    const body = typeof method === 'string' ? bodies[method] : undefined;
    const ref = `${meta.name}.${String(method)}`;
    prototype[method] =
      typeof body === 'function'
        ? function (input: unknown, ctx: OperationContext) {
            return (body as OperationBody).call(operations, input, ctx);
          }
        : function () {
            throw new ZelkovaError('internal', `The fake of the context "${meta.name}" does not define the operation "${ref}".`, {
              operation: ref,
            });
          };
    Operation(options)(fake.prototype, method, Object.getOwnPropertyDescriptor(fake.prototype, method)!);
  }
  DataContext(meta.name, meta.options)(fake);
  FAKES.add(fake);
  return fake as unknown as FakeContext;
}

/**
 * Wraps an operation body so that it throws `ZelkovaError(code)` the first `n` times.
 * After that, each call goes to `then`. The retry rules of the code apply, as in production.
 */
export function failTimes<F extends (...args: never[]) => unknown>(n: number, code: ErrorCode, then: F): F {
  let failures = 0;
  const wrapped = function (this: unknown, ...args: never[]): unknown {
    if (failures < n) {
      failures += 1;
      throw new ZelkovaError(code, `failTimes: failure ${failures} of ${n}.`);
    }
    return then.apply(this, args);
  };
  return wrapped as F;
}

/** What `fakeFileContext` returns. The test reads and writes its files directly with `read`, `write` and `list`. */
export type FakeFileContext = FakeContext & {
  read(path: string): Promise<string | null>;
  write(path: string, body: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
};

/** A fake file context under one context name: a real `fileContext` over an in-memory storage adapter. */
export interface BoundFakeFileContext {
  context: ContextClass;
  adapter: string;
  configured: ConfiguredAdapter;
}

const FAKE_FILES = new WeakMap<object, (name: string) => BoundFakeFileContext>();

/**
 * The function that gives a fake file context its name, or `undefined` for each other
 * value. The testing module calls it with the key of the `contexts` option.
 */
export function fakeFileContextOf(value: unknown): ((name: string) => BoundFakeFileContext) | undefined {
  return typeof value === 'function' ? FAKE_FILES.get(value) : undefined;
}

/**
 * An in-memory file context. The testing module gives it the key of the `contexts`
 * option as its name. It is a real `fileContext` with one route, `''`, to an in-memory
 * storage adapter named `fake-files-<name>`. So the path checks, the permissions and
 * the effects apply as in production. The test helpers `read`, `write` and `list` do
 * the path checks too, but no permission check. The default permissions are
 * `<name>:read` and `<name>:write`.
 */
export function fakeFileContext(options: { permissions?: { read: Permission; write: Permission } } = {}): FakeFileContext {
  const files: MemoryFiles = new Map();
  const local = new MemoryStorageAdapter({ files });
  const ctx = { signal: new AbortController().signal, idempotencyKey: 'fake-file-context' };

  const fake = class {};
  Object.defineProperty(fake, 'name', { value: 'FakeFileContext' });
  Object.defineProperty(fake, 'fakeOf', { value: fake });
  Object.defineProperties(fake, {
    read: {
      value: async (path: string): Promise<string | null> => {
        checkPath(path);
        const file = await local.get(path, ctx);
        return file === null ? null : new TextDecoder().decode(file.body);
      },
    },
    write: {
      value: async (path: string, body: string): Promise<void> => {
        checkPath(path);
        await local.put(path, new TextEncoder().encode(body), {}, ctx);
      },
    },
    list: {
      value: async (prefix: string): Promise<string[]> => {
        checkPrefix(prefix);
        return [...files.keys()].filter((path) => path.startsWith(prefix)).sort();
      },
    },
  });
  FAKE_FILES.set(fake, (name) => {
    const adapter = `fake-files-${name}`;
    const permissions = options.permissions ?? { read: `${name}:read` as Permission, write: `${name}:write` as Permission };
    return {
      context: fileContext(name, { routes: { '': adapter }, writeTo: adapter, permissions }),
      adapter,
      configured: configureAdapter(MemoryStorageAdapter, { files }),
    };
  });
  FAKES.add(fake);
  return fake as unknown as FakeFileContext;
}
