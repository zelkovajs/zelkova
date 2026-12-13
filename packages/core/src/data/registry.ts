import { z } from 'zod';

import { ZelkovaError, isPermission, isValidName } from '../contracts/index.js';
import type { Permission } from '../contracts/index.js';
import type { DeclaredPermissions } from '../access/index.js';

import type { AdapterKind, AdapterRegistry } from './adapters.js';
import { contextOf, dataSourcesOf, operationsOf } from './contexts.js';
import type { ContextClass } from './contexts.js';
import { fileContextOf, prefixProblem } from './files.js';
import type { FileContextMeta } from './files.js';
import { isZodSchema } from './schema.js';

/** One operation after the startup checks. */
export interface OperationDefinition {
  context: string;
  name: string;
  permissions: readonly Permission[];
  effect: 'read' | 'write';
  onSourceFailure: 'fail' | 'partial';
  input: z.ZodType;
  output: z.ZodType | undefined;
  /** The input schema as JSON Schema, made once at startup. */
  inputSchema: object;
}

/** One data context after the startup checks. */
export interface ContextDefinition {
  name: string;
  /** The adapters that the context declares with `@DataSource`, in declaration order and without repeats. */
  adapters: readonly string[];
  /** The adapter of each constructor parameter, by parameter index. */
  parameters: ReadonlyMap<number, string>;
  /** The kind of each adapter of `adapters`. A database adapter gets a `DataAdapterClient`, and a storage adapter a `FileAdapterClient`. */
  kinds: ReadonlyMap<string, AdapterKind>;
  operations: ReadonlyMap<string, OperationDefinition>;
  /** The models of `restricted.models`, sorted and without repeats, or `null` for a context that is not restricted. */
  restrictedModels: readonly string[] | null;
  target: ContextClass;
}

/** The data contexts of the application, by name. */
export interface ContextRegistry {
  get(name: string): ContextDefinition | undefined;
  all(): readonly ContextDefinition[];
  /** The operation that `<context>.<operation>` names, or `undefined`. */
  operation(ref: string): OperationDefinition | undefined;
  /** The permissions that the operations declare, for access management. */
  declared(): DeclaredPermissions;
}

export interface DefineContextsOptions {
  /** The adapters of the application. Each `@DataSource` must name one of them. */
  adapters: AdapterRegistry;
  /**
   * The other classes of the application, for example the workflow classes. A
   * `@DataSource` in one of them fails startup.
   */
  others?: readonly object[];
  /** The models that the LLM provider registers. Each model of `restricted.models` must be one of them. */
  models?: readonly string[];
}

/**
 * Runs the startup checks for the contexts of SPECS.md, section "Tools, data contexts,
 * and adapters", part "4. Behavior", and returns the registry. It also runs the
 * placement rule for `@DataSource`.
 * @throws {ZelkovaError} with the code `invalid_input` if a check finds a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export function defineContexts(classes: readonly ContextClass[], options: DefineContextsOptions): ContextRegistry {
  const problems: string[] = [];
  const byName = new Map<string, ContextDefinition>();

  for (const target of classes) {
    const meta = contextOf(target);
    // Parameter decorators run from the last parameter to the first, so sort by index.
    const uses = [...dataSourcesOf(target)].sort((a, b) => a.index - b.index);
    if (meta === undefined) {
      problems.push(`The class "${target.name}" has no @DataContext decorator.`);
      continue;
    }
    const label = `The context "${meta.name}"`;
    const before = problems.length;
    if (typeof meta.name !== 'string' || !isValidName(meta.name)) {
      problems.push(`The context of the class "${target.name}" has a name that does not match ^[a-z][a-z0-9_-]{0,62}$.`);
    } else if (byName.has(meta.name)) {
      problems.push(`Two contexts have the name "${meta.name}".`);
    }
    const restrictedModels = restrictionOf(label, meta.options, options.models ?? [], problems);

    // The routes of a file context. Its route checks replace the adapter checks of @DataSource.
    const file = fileContextOf(target);
    if (file !== undefined) problems.push(...fileContextProblems(label, file, options.adapters));

    // The adapters of the constructor. The kind of the adapter selects the client.
    const parameters = new Map<number, string>();
    const adapters: string[] = [];
    const kinds = new Map<string, AdapterKind>();
    for (const use of uses) {
      if (use.method !== undefined) {
        problems.push(`${label} has @DataSource('${use.adapter}') on a parameter of the method "${String(use.method)}". Use @DataSource only in a constructor.`);
        continue;
      }
      const adapter = options.adapters.get(use.adapter);
      if (adapter === undefined) {
        if (file === undefined) problems.push(`${label} uses the adapter "${use.adapter}", which the application module does not register.`);
      } else {
        kinds.set(use.adapter, adapter.kind);
      }
      parameters.set(use.index, use.adapter);
      if (!adapters.includes(use.adapter)) adapters.push(use.adapter);
    }
    for (let i = 0; i < target.length; i += 1) {
      if (!parameters.has(i)) {
        problems.push(`${label} has a constructor parameter ${i} with no @DataSource. A context can inject only adapter clients.`);
      }
    }

    // The operations.
    const operations = new Map<string, OperationDefinition>();
    for (const [method, opts] of operationsOf(target as unknown as { prototype: object })) {
      const name = String(method);
      const opLabel = `The operation "${meta.name}.${name}"`;
      if (typeof method !== 'string') {
        problems.push(`${opLabel} has a symbol as its name. An operation needs a string name.`);
        continue;
      }
      if (typeof (target.prototype as Record<string, unknown>)[method] !== 'function') {
        problems.push(`${opLabel} is not a method.`);
        continue;
      }
      const opBefore = problems.length;
      let inputSchema: object = {};
      if (!isZodSchema(opts.input)) {
        problems.push(`${opLabel} has no input schema. Give each @Operation a zod input schema.`);
      } else {
        try {
          // The body of a file put can be a Uint8Array, which JSON Schema cannot express. A model sends a string.
          inputSchema = z.toJSONSchema(opts.input, file !== undefined ? { io: 'input', unrepresentable: 'any' } : { io: 'input' });
        } catch (error) {
          problems.push(`${opLabel} has an input schema that JSON Schema cannot express: ${(error as Error).message}`);
        }
      }
      if (opts.output !== undefined && !isZodSchema(opts.output)) problems.push(`${opLabel} has an output that is not a zod schema.`);
      const permissions = Array.isArray(opts.permissions) ? opts.permissions : [];
      if (!Array.isArray(opts.permissions)) problems.push(`${opLabel} has no permissions list.`);
      for (const permission of permissions) {
        if (typeof permission !== 'string' || !isPermission(permission)) {
          problems.push(`${opLabel} declares the permission "${String(permission)}", which is not <namespace>:<action>.`);
        }
      }
      const effect = opts.effect ?? 'read';
      if (effect !== 'read' && effect !== 'write') problems.push(`${opLabel} has the effect "${String(effect)}". Use read or write.`);
      const onSourceFailure = opts.onSourceFailure ?? 'fail';
      if (onSourceFailure !== 'fail' && onSourceFailure !== 'partial') {
        problems.push(`${opLabel} has the failure policy "${String(onSourceFailure)}". Use fail or partial.`);
      }
      if (problems.length > opBefore) continue;
      operations.set(method, {
        context: meta.name,
        name: method,
        permissions: [...permissions],
        effect,
        onSourceFailure,
        input: opts.input,
        output: opts.output,
        inputSchema,
      });
    }

    if (problems.length > before) continue;
    byName.set(meta.name, { name: meta.name, adapters, parameters, kinds, operations, restrictedModels, target });
  }

  // The placement rule: a @DataSource outside a @DataContext constructor fails startup.
  const contextClasses = new Set<object>(classes);
  for (const other of options.others ?? []) {
    if (contextClasses.has(other)) continue;
    for (const use of dataSourcesOf(other)) {
      const name = (other as { name?: string }).name ?? 'anonymous';
      problems.push(`The class "${name}" uses @DataSource('${use.adapter}'), but it is not a data context. Use @DataSource only in a @DataContext constructor.`);
    }
  }

  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The data contexts have problems:\n- ${problems.join('\n- ')}`, { problems });
  }

  const all = [...byName.values()];
  const declared = new Map<Permission, string[]>();
  for (const context of all) {
    for (const operation of context.operations.values()) {
      for (const permission of operation.permissions) {
        const users = declared.get(permission) ?? [];
        users.push(`operation:${context.name}.${operation.name}`);
        declared.set(permission, users);
      }
    }
  }

  return {
    get: (name) => byName.get(name),
    all: () => all,
    operation(ref) {
      const dot = ref.indexOf('.');
      if (dot < 0) return undefined;
      return byName.get(ref.slice(0, dot))?.operations.get(ref.slice(dot + 1));
    },
    declared: () => ({ all: () => declared }),
  };
}

/**
 * The models of the `restricted` option, sorted and without repeats, or `null` without
 * the option. Each model must be registered. A problem goes into `problems`.
 */
function restrictionOf(label: string, options: unknown, models: readonly string[], problems: string[]): readonly string[] | null {
  const restricted = typeof options === 'object' && options !== null ? (options as { restricted?: unknown }).restricted : undefined;
  if (restricted === undefined) return null;
  const list = typeof restricted === 'object' && restricted !== null ? (restricted as { models?: unknown }).models : undefined;
  if (!Array.isArray(list) || !list.every((model) => typeof model === 'string')) {
    problems.push(`${label} sets "restricted" without a list of model names in "models".`);
    return null;
  }
  for (const model of list) {
    if (!models.includes(model)) problems.push(`${label} approves the model "${model}", which the LLM provider does not register.`);
  }
  return [...new Set(list)].sort();
}

/** The startup checks of a file context: each route names a storage adapter, and `writeTo` is the adapter of a route. */
function fileContextProblems(label: string, file: FileContextMeta, adapters: AdapterRegistry): string[] {
  const problems: string[] = [];
  if (typeof file.rawRoutes !== 'object' || file.rawRoutes === null || Object.keys(file.rawRoutes).length === 0) {
    return [`${label} has no routes. Give a file context one route or more.`];
  }
  for (const [prefix, name] of Object.entries(file.rawRoutes as Record<string, unknown>)) {
    const problem = prefixProblem(prefix);
    if (problem !== null) problems.push(`${label} has the route "${prefix}", which is not a valid prefix: ${problem}`);
    if (typeof name !== 'string') {
      problems.push(`${label} routes "${prefix}" to a value that is not an adapter name.`);
      continue;
    }
    const adapter = adapters.get(name);
    if (adapter === undefined) {
      problems.push(`${label} routes "${prefix}" to the adapter "${name}", which the application module does not register.`);
    } else if (adapter.kind !== 'storage') {
      problems.push(`${label} routes "${prefix}" to the adapter "${name}", which is a ${adapter.kind} adapter. Use a storage adapter.`);
    }
  }
  if (!file.routes.some((route) => route.adapter === file.writeTo)) {
    problems.push(`${label} writes to "${String(file.writeTo)}", which is not the adapter of one of its routes.`);
  }
  return problems;
}
