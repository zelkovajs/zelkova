import { z } from 'zod';

import { ZelkovaError, isPermission, isValidName } from '../contracts/index.js';
import type { Permission } from '../contracts/index.js';
import type { DeclaredPermissions } from '../access/index.js';

import type { AdapterRegistry } from './adapters.js';
import { contextOf, dataSourcesOf, operationsOf } from './contexts.js';
import type { ContextClass } from './contexts.js';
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
  operations: ReadonlyMap<string, OperationDefinition>;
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
    if (typeof meta.options === 'object' && meta.options !== null && 'restricted' in meta.options) {
      problems.push(`${label} sets "restricted". Restricted contexts arrive in milestone 5 of Zelkova.`);
    }

    // The adapters of the constructor.
    const parameters = new Map<number, string>();
    const adapters: string[] = [];
    for (const use of uses) {
      if (use.method !== undefined) {
        problems.push(`${label} has @DataSource('${use.adapter}') on a parameter of the method "${String(use.method)}". Use @DataSource only in a constructor.`);
        continue;
      }
      const adapter = options.adapters.get(use.adapter);
      if (adapter === undefined) {
        problems.push(`${label} uses the adapter "${use.adapter}", which the application module does not register.`);
      } else if (adapter.kind !== 'database') {
        problems.push(`${label} uses the adapter "${use.adapter}" as a database adapter, but it is a ${adapter.kind} adapter.`);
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
          inputSchema = z.toJSONSchema(opts.input, { io: 'input' });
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
    byName.set(meta.name, { name: meta.name, adapters, parameters, operations, target });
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
