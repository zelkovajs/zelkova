import { z } from 'zod';

import { ZelkovaError } from '../contracts/index.js';
import type { Permission } from '../contracts/index.js';
import type { DeclaredPermissions } from '../access/index.js';
import type { ContextRegistry } from '../data/index.js';

import type { Effect, OperationTool, ToolDefinition } from './types.js';

/** The pattern of a tool name. Unlike other names, a tool name has no hyphen. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/** The most characters of a tool description. */
export const DESCRIPTION_MAX = 1_024;

const OPERATION_TOOLS = new WeakSet<object>();

/** A tool that only exposes one context operation; reuses its input, output, permissions, and effect. */
export function fromOperation<const O extends `${string}.${string}`, const N extends string>(
  operation: O,
  options: { name: N; description: string },
): OperationTool<N, O> {
  const tool: OperationTool<N, O> & { options: object } = {
    kind: 'operation',
    operation,
    name: options.name,
    description: options.description,
    // The startup checks read the options for fields that a later milestone adds.
    options,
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
  /** `<context>.<operation>`. */
  operation: string;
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
}

/**
 * Runs the startup checks for the tools of SPECS.md, section "Tools, data contexts,
 * and adapters", part "4. Behavior", and returns the registry.
 * @throws {ZelkovaError} with the code `invalid_input` if a check finds a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export function defineTools(tools: readonly ToolDefinition[], options: DefineToolsOptions): ToolRegistry {
  const problems: string[] = [];
  const byName = new Map<string, ToolEntry>();
  const seen = new Set<string>();

  tools.forEach((tool: unknown, index) => {
    if (typeof tool === 'function') {
      problems.push(`The tool registry lists the class "${tool.name}". Class tools arrive in milestone 2 of Zelkova.`);
      return;
    }
    if (typeof tool !== 'object' || tool === null || !OPERATION_TOOLS.has(tool)) {
      problems.push(`The tool registry entry ${index} is not a tool. Make each entry with fromOperation.`);
      return;
    }
    const definition = tool as OperationTool & { options: Record<string, unknown> };
    const name = definition.name;
    const label = typeof name === 'string' ? `The tool "${name}"` : `The tool registry entry ${index}`;
    const before = problems.length;
    if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name)) {
      problems.push(`${label} has a name that does not match ^[a-z][a-z0-9_]{0,62}$.`);
    } else if (seen.has(name)) {
      problems.push(`The tool registry lists the tool "${name}" twice.`);
    } else {
      seen.add(name);
    }
    if (typeof definition.description !== 'string' || definition.description.trim() === '') {
      problems.push(`${label} has no description.`);
    } else if (definition.description.length > DESCRIPTION_MAX) {
      problems.push(`${label} has a description of ${definition.description.length} characters. The limit is ${DESCRIPTION_MAX}.`);
    }
    if ('repeatSafe' in definition.options) {
      problems.push(`${label} sets "repeatSafe". repeatSafe arrives in milestone 2 of Zelkova.`);
    }
    const operation = options.contexts.operation(definition.operation);
    if (operation === undefined) {
      problems.push(`${label} names the operation "${definition.operation}", which no data context has.`);
    } else if (operation.output !== undefined) {
      try {
        z.toJSONSchema(operation.output, { io: 'output' });
      } catch (error) {
        problems.push(`${label} has an output schema that JSON Schema cannot express: ${(error as Error).message}`);
      }
    }
    if (problems.length > before || operation === undefined) return;
    byName.set(name, {
      name,
      description: definition.description,
      // A write operation makes an action tool, and a read operation makes a read tool.
      effect: operation.effect === 'write' ? 'action' : 'read',
      permissions: operation.permissions,
      repeatSafe: true,
      input: operation.input,
      output: operation.output,
      inputSchema: operation.inputSchema,
      operation: definition.operation,
    });
  });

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
