import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode } from '../contracts/index.js';
import { currentAdapterSet } from '../access/index.js';
import type { AccessManagement } from '../access/index.js';

import type { DataAdapter } from './adapters.js';
import type { DataAdapterClient, OperationContext, PartialResult } from './contexts.js';
import type { ContextDefinition, ContextRegistry, OperationDefinition } from './registry.js';
import { issuesOf } from './schema.js';
import { currentCallScope, currentOperationFrame, peekOperationFrame, withOperationFrame } from './scope.js';
import type { OperationFrame } from './scope.js';

/** The error codes that a `partial` operation turns into a missing result. */
export const PARTIAL_CODES: readonly ErrorCode[] = ['source_unavailable', 'timeout', 'rate_limited'];

export interface DataOptions {
  contexts: ContextRegistry;
  /** Access management. It checks each operation and holds the adapter instances. */
  access: Pick<AccessManagement, 'operation' | 'connections'>;
}

/** The data contexts of a running instance. */
export interface DataModule {
  readonly contexts: ContextRegistry;
  /** The proxy of a context. Each operation of the proxy runs the checks of an operation call. */
  context<T extends object = Record<string, unknown>>(name: string): T;
  /** Calls the operation that `<context>.<operation>` names, through its proxy. */
  call(ref: string, input: unknown): Promise<unknown>;
}

/**
 * Makes one instance of each context, with one data client for each `@DataSource`,
 * and one proxy for each instance. Contexts are singletons.
 */
export function createData(options: DataOptions): DataModule {
  const { contexts, access } = options;
  const proxies = new Map<string, Record<string, unknown>>();

  for (const definition of contexts.all()) {
    const args: unknown[] = [];
    for (const [index, adapter] of definition.parameters) args[index] = dataClient(definition.name, adapter);
    const instance = new (definition.target as unknown as new (...a: unknown[]) => object)(...args);
    const methods = new Map<string, (input: unknown) => Promise<unknown>>();
    for (const operation of definition.operations.values()) {
      methods.set(operation.name, (input) => invoke(access, definition, operation, instance, input));
    }
    const proxy = new Proxy(instance, {
      get(target, property) {
        if (typeof property === 'string') {
          const method = methods.get(property);
          if (method !== undefined) return method;
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
      set() {
        return false;
      },
    });
    proxies.set(definition.name, proxy as Record<string, unknown>);
  }

  return {
    contexts,
    context<T extends object>(name: string): T {
      const proxy = proxies.get(name);
      if (proxy === undefined) throw new ZelkovaError('internal', `The data context "${name}" does not exist.`, { context: name });
      return proxy as T;
    },
    call(ref, input) {
      const operation = contexts.operation(ref);
      if (operation === undefined) {
        return Promise.reject(new ZelkovaError('internal', `The operation "${ref}" does not exist.`, { operation: ref }));
      }
      const method = proxies.get(operation.context)?.[operation.name] as (input: unknown) => Promise<unknown>;
      return method(input);
    },
  };
}

/** One call of an operation: steps 1 to 6 of "Calling an operation" in the spec. */
async function invoke(
  access: DataOptions['access'],
  context: ContextDefinition,
  operation: OperationDefinition,
  instance: object,
  input: unknown,
): Promise<unknown> {
  const ref = `${context.name}.${operation.name}`;
  // 1. The call scope of a tool.
  const scope = currentCallScope();
  if (scope === undefined) {
    throw new ZelkovaError('internal', `Code called the operation "${ref}" outside a tool call. Call an operation only from a tool.`, {
      operation: ref,
    });
  }
  if (peekOperationFrame() !== undefined) {
    throw new ZelkovaError('internal', `An operation called the operation "${ref}". A context may not call another context.`, {
      operation: ref,
    });
  }
  // The effect of the tool.
  if (scope.effect === 'read' && operation.effect === 'write') {
    throw new ZelkovaError('internal', `The read tool "${scope.tool}" called the write operation "${ref}".`, {
      tool: scope.tool,
      operation: ref,
    });
  }
  // 2. The input.
  const parsed = operation.input.safeParse(input);
  if (!parsed.success) {
    throw new ZelkovaError('invalid_input', `The input of the operation "${ref}" is not valid:\n${issuesOf(parsed.error)}`, {
      operation: ref,
    });
  }

  // A `partial` operation runs without the adapters that are unavailable already.
  // Their clients then act as a failed call.
  const skipped = new Set<string>();
  if (operation.onSourceFailure === 'partial') {
    const down = new Set(access.connections().filter((c) => c.status === 'unavailable').map((c) => c.adapter));
    for (const adapter of context.adapters) if (down.has(adapter)) skipped.add(adapter);
  }

  // 3. The permission check, and the adapters of this call.
  return access.operation(
    scope.caller,
    {
      context: context.name,
      operation: operation.name,
      requires: operation.permissions,
      adapters: context.adapters.filter((adapter) => !skipped.has(adapter)),
    },
    async () => {
      const frame: OperationFrame = {
        context: context.name,
        operation: operation.name,
        onSourceFailure: operation.onSourceFailure,
        scope,
        unavailable: new Set(),
        skipped,
        open: true,
      };
      const ctx: OperationContext = {
        runId: scope.runId,
        accountId: scope.accountId,
        signal: scope.signal,
        idempotencyKey: scope.idempotencyKey,
      };
      // 4. The method. Calls through `this` reach the instance, so they are part of this operation.
      const method = (instance as Record<string, (input: unknown, ctx: OperationContext) => unknown>)[operation.name]!;
      const value = await withOperationFrame(frame, async () => method.call(instance, parsed.data, ctx));
      // 6. The output.
      if (operation.output !== undefined && !operation.output.safeParse(value).success) {
        throw new ZelkovaError('internal', `The result of the operation "${ref}" does not match its output schema.`, { operation: ref });
      }
      if (operation.onSourceFailure === 'fail') return value;
      const result: PartialResult<unknown> = {
        value,
        incomplete: frame.unavailable.size > 0,
        unavailable: [...frame.unavailable],
      };
      return result;
    },
  );
}

/** The client of one adapter in one context. It holds no adapter: each call resolves through the current operation. */
function dataClient(context: string, adapter: string): DataAdapterClient {
  return {
    async execute<T>(operation: string, input: unknown): Promise<T> {
      const frame = currentOperationFrame();
      if (frame.context !== context) {
        throw new ZelkovaError('internal', `A client of the context "${context}" ran in an operation of the context "${frame.context}".`, {
          context,
          adapter,
        });
      }
      const partial = frame.onSourceFailure === 'partial';
      if (frame.skipped.has(adapter)) {
        frame.unavailable.add(adapter);
        return null as T;
      }
      const instance = currentAdapterSet().get<DataAdapter>(adapter);
      const operations = instance.operations();
      const spec = Object.hasOwn(operations, operation) ? operations[operation] : undefined;
      if (spec === undefined) {
        throw new ZelkovaError('internal', `The adapter "${adapter}" does not list the operation "${operation}".`, { adapter, operation });
      }
      if (spec.effect === 'write' && frame.scope.effect === 'read') {
        throw new ZelkovaError('internal', `The read tool "${frame.scope.tool}" reached the write operation "${operation}" of the adapter "${adapter}".`, {
          tool: frame.scope.tool,
          adapter,
          operation,
        });
      }
      const parsed = spec.input.safeParse(input);
      if (!parsed.success) {
        throw new ZelkovaError('invalid_input', `The input of the operation "${operation}" of the adapter "${adapter}" is not valid:\n${issuesOf(parsed.error)}`, {
          adapter,
          operation,
        });
      }
      let result: unknown;
      try {
        result = await instance.execute(operation, parsed.data, {
          signal: frame.scope.signal,
          idempotencyKey: frame.scope.idempotencyKey,
        });
      } catch (error) {
        if (partial && error instanceof ZelkovaError && PARTIAL_CODES.includes(error.code)) {
          frame.unavailable.add(adapter);
          return null as T;
        }
        throw error;
      }
      if (spec.output !== undefined && !spec.output.safeParse(result).success) {
        throw new ZelkovaError('internal', `The result of the operation "${operation}" of the adapter "${adapter}" does not match its output schema.`, {
          adapter,
          operation,
        });
      }
      return result as T;
    },
  };
}
