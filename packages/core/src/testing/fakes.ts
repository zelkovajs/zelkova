import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode } from '../contracts/index.js';
import { DataContext, Operation, contextOf, operationsOf } from '../data/index.js';
import type { ContextClass, OperationContext } from '../data/index.js';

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
