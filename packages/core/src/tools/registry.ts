import { z } from 'zod';

import { ZelkovaError, isPermission } from '../contracts/index.js';
import type { Permission } from '../contracts/index.js';
import type { DeclaredPermissions } from '../access/index.js';
import { isZodSchema } from '@zelkovajs/adapter-kit/contracts';
import type { ContextRegistry } from '../data/index.js';

import { contextUsesOf, toolOptionsOf } from './decorators.js';
import type { Effect, OperationTool, ToolClass, ToolDefinition } from './types.js';

/** The pattern of a tool name. Unlike other names, a tool name has no hyphen. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/** The most characters of a tool description. */
export const DESCRIPTION_MAX = 1_024;

const OPERATION_TOOLS = new WeakSet<object>();

/** A tool that only exposes one context operation; reuses its input, output, permissions, and effect. */
export function fromOperation<const O extends `${string}.${string}`, const N extends string>(
  operation: O,
  options: { name: N; description: string; repeatSafe?: boolean },
): OperationTool<N, O> {
  const tool: OperationTool<N, O> = {
    kind: 'operation',
    operation,
    name: options.name,
    description: options.description,
    ...(options.repeatSafe !== undefined ? { repeatSafe: options.repeatSafe } : {}),
  };
  OPERATION_TOOLS.add(tool);
  return tool;
}

/** One tool after the startup checks. */
export interface ToolEntry {
  name: string;
  description: string;
  effect: Effect;
  permissions: readonly Permission[];
  repeatSafe: boolean;
  input: z.ZodType;
  output: z.ZodType | undefined;
  /** The input schema as JSON Schema, made once at startup. */
  inputSchema: object;
  /** `<context>.<operation>` for a `fromOperation` tool. `undefined` for a class tool. */
  operation: string | undefined;
  /** The class of a class tool, and the context of each constructor parameter by index. */
  target: { cls: ToolClass; contexts: ReadonlyMap<number, string> } | undefined;
}

/** The tools of the application, by name. */
export interface ToolRegistry {
  get(name: string): ToolEntry | undefined;
  all(): readonly ToolEntry[];
  /** The name of each tool. Give it to `defineWorkflows` as `tools`, for the `autoApprove` check. */
  names(): ReadonlySet<string>;
  /** The permissions that the tools declare, for access management. */
  declared(): DeclaredPermissions;
}

export interface DefineToolsOptions {
  contexts: ContextRegistry;
  /**
   * The other classes of the application, for example the workflow, provider and
   * context classes. A `@Context` in one of them fails startup.
   */
  others?: readonly object[];
}

/**
 * Runs the startup checks for the tools of SPECS.md, section "Tools, data contexts,
 * and adapters", part "4. Behavior", and returns the registry. It also runs the
 * placement rule for `@Context`.
 * @throws {ZelkovaError} with the code `invalid_input` if a check finds a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export function defineTools(tools: readonly ToolDefinition[], options: DefineToolsOptions): ToolRegistry {
  const problems: string[] = [];
  const byName = new Map<string, ToolEntry>();
  const seen = new Set<string>();
  const toolClasses = new Set<object>();

  /** The checks of the name and the description, for both kinds of tool. */
  const checkCommon = (name: unknown, description: unknown, label: string): void => {
    if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name)) {
      problems.push(`${label} has a name that does not match ^[a-z][a-z0-9_]{0,62}$.`);
    } else if (seen.has(name)) {
      problems.push(`The tool registry lists the tool "${name}" twice.`);
    } else {
      seen.add(name);
    }
    if (typeof description !== 'string' || description.trim() === '') {
      problems.push(`${label} has no description.`);
    } else if (description.length > DESCRIPTION_MAX) {
      problems.push(`${label} has a description of ${description.length} characters. The limit is ${DESCRIPTION_MAX}.`);
    }
  };

  /** The `repeatSafe` rule: a boolean, and a read tool declares it only as true. */
  const checkRepeatSafe = (repeatSafe: unknown, effect: Effect, label: string): void => {
    if (repeatSafe === undefined) return;
    if (typeof repeatSafe !== 'boolean') {
      problems.push(`${label} sets "repeatSafe" to a value that is not true or false.`);
    } else if (!repeatSafe && effect === 'read') {
      problems.push(`${label} is a read tool with "repeatSafe: false". Only an action tool can set repeatSafe to false.`);
    }
  };

  tools.forEach((tool: unknown, index) => {
    if (typeof tool === 'function') {
      toolClasses.add(tool);
      const entry = classTool(tool as ToolClass);
      if (entry !== undefined) byName.set(entry.name, entry);
      return;
    }
    if (typeof tool !== 'object' || tool === null || !OPERATION_TOOLS.has(tool)) {
      problems.push(`The tool registry entry ${index} is not a tool. Make each entry with fromOperation or a @Tool class.`);
      return;
    }
    const definition = tool as OperationTool;
    const name = definition.name;
    const label = typeof name === 'string' ? `The tool "${name}"` : `The tool registry entry ${index}`;
    const before = problems.length;
    checkCommon(name, definition.description, label);
    const operation = options.contexts.operation(definition.operation);
    if (operation === undefined) {
      problems.push(`${label} names the operation "${definition.operation}", which no data context has.`);
    } else {
      checkRepeatSafe(definition.repeatSafe, operation.effect === 'write' ? 'action' : 'read', label);
      if (operation.output !== undefined) checkJsonSchema(operation.output, 'output', label);
    }
    if (problems.length > before || operation === undefined) return;
    byName.set(name, {
      name,
      description: definition.description,
      // A write operation makes an action tool, and a read operation makes a read tool.
      effect: operation.effect === 'write' ? 'action' : 'read',
      permissions: operation.permissions,
      repeatSafe: definition.repeatSafe ?? true,
      input: operation.input,
      output: operation.output,
      inputSchema: operation.inputSchema,
      operation: definition.operation,
      target: undefined,
    });
  });

  /** The checks of one `@Tool` class. Returns the entry, or `undefined` after a problem. */
  function classTool(cls: ToolClass): ToolEntry | undefined {
    const opts = toolOptionsOf(cls);
    if (opts === undefined) {
      problems.push(`The tool registry lists the class "${cls.name}", which has no @Tool decorator.`);
      return undefined;
    }
    const name = opts.name;
    const label = typeof name === 'string' ? `The tool "${name}"` : `The tool of the class "${cls.name}"`;
    const before = problems.length;
    checkCommon(name, opts.description, label);
    const effect = opts.effect;
    if (effect !== 'read' && effect !== 'action') {
      problems.push(`${label} has the effect "${String(effect)}". Declare effect: 'read' or effect: 'action'.`);
    } else {
      checkRepeatSafe(opts.repeatSafe, effect, label);
    }
    let inputSchema: object = {};
    if (!isZodSchema(opts.input)) {
      problems.push(`${label} has no input schema. Give each @Tool a zod input schema.`);
    } else {
      inputSchema = checkJsonSchema(opts.input, 'input', label) ?? {};
    }
    if (opts.output !== undefined) {
      if (!isZodSchema(opts.output)) problems.push(`${label} has an output that is not a zod schema.`);
      else checkJsonSchema(opts.output, 'output', label);
    }
    const permissions = Array.isArray(opts.permissions) ? opts.permissions : [];
    if (!Array.isArray(opts.permissions)) problems.push(`${label} has no permissions list.`);
    for (const permission of permissions) {
      if (typeof permission !== 'string' || !isPermission(permission)) {
        problems.push(`${label} declares the permission "${String(permission)}", which is not <namespace>:<action>.`);
      }
    }
    if (typeof (cls.prototype as Record<string, unknown>).handle !== 'function') {
      problems.push(`${label} has no handle method. Give the class a method handle(input, ctx).`);
    }
    // The constructor takes only data contexts, each with @Context.
    const contexts = new Map<number, string>();
    for (const use of contextUsesOf(cls)) {
      if (use.method !== undefined) {
        problems.push(`${label} has @Context('${use.context}') on a parameter of the method "${String(use.method)}". Use @Context only in a constructor.`);
        continue;
      }
      if (options.contexts.get(use.context) === undefined) {
        problems.push(`${label} uses the data context "${use.context}", which the application module does not register.`);
      }
      contexts.set(use.index, use.context);
    }
    for (let i = 0; i < cls.length; i += 1) {
      if (!contexts.has(i)) {
        problems.push(`${label} has a constructor parameter ${i} with no @Context. A tool can inject only data contexts.`);
      }
    }
    if (problems.length > before) return undefined;
    return {
      name,
      description: opts.description,
      effect,
      permissions: [...permissions],
      repeatSafe: opts.repeatSafe ?? true,
      input: opts.input,
      output: opts.output,
      inputSchema,
      operation: undefined,
      target: { cls, contexts },
    };
  }

  /** Converts the schema to JSON Schema. Records a problem and returns `undefined` if it cannot. */
  function checkJsonSchema(schema: z.ZodType, io: 'input' | 'output', label: string): object | undefined {
    try {
      return z.toJSONSchema(schema, { io });
    } catch (error) {
      problems.push(`${label} has an ${io} schema that JSON Schema cannot express: ${(error as Error).message}`);
      return undefined;
    }
  }

  // The placement rule: a @Context outside a @Tool constructor fails startup.
  for (const other of options.others ?? []) {
    if (toolClasses.has(other)) continue;
    for (const use of contextUsesOf(other)) {
      const name = (other as { name?: string }).name ?? 'anonymous';
      problems.push(`The class "${name}" uses @Context('${use.context}'), but it is not a tool. Use @Context only in a @Tool constructor.`);
    }
  }

  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The tools have problems:\n- ${problems.join('\n- ')}`, { problems });
  }

  const all = [...byName.values()];
  const declared = new Map<Permission, string[]>();
  for (const tool of all) {
    for (const permission of tool.permissions) {
      const users = declared.get(permission) ?? [];
      users.push(`tool:${tool.name}`);
      declared.set(permission, users);
    }
  }
  const names = new Set(byName.keys());
  return {
    get: (name) => byName.get(name),
    all: () => all,
    names: () => names,
    declared: () => ({ all: () => declared }),
  };
}

/** Joins the declared permissions of several registries into one, for `createAccess`. */
export function mergeDeclared(...parts: readonly DeclaredPermissions[]): DeclaredPermissions {
  const merged = new Map<Permission, string[]>();
  for (const part of parts) {
    for (const [permission, users] of part.all()) {
      const list = merged.get(permission) ?? [];
      list.push(...users);
      merged.set(permission, list);
    }
  }
  return { all: () => merged };
}
