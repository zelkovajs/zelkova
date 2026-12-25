import { z } from 'zod';

import { ZelkovaError, isPermission, isValidName, isWorkflowName, parseDuration, standardOutput, writeLine } from '../contracts/index.js';
import type { OutputLine, Permission, StartableWorkflow, WorkflowDiagram } from '../contracts/index.js';
import type { DeclaredPermissions } from '../access/index.js';

import { workflowDiagram } from './workflow-diagram.js';
import { workflowOptionsOf } from './workflow.js';
import type { WorkflowClass } from './workflow.js';

/** One workflow after the startup checks. */
export interface WorkflowDefinition {
  name: string;
  description: string;
  version: number;
  permissions: readonly Permission[];
  /** Each permission that a wait of the workflow names in `from: { permission }`. */
  answerPermissions: readonly Permission[];
  input: z.ZodType;
  output: z.ZodType | undefined;
  /** The input schema as JSON Schema, made once at startup. */
  inputSchema: object;
  /** The diagram of the sections in `run()`, made once at startup. `undefined` for a workflow with no section. */
  diagram: WorkflowDiagram | undefined;
  /** The run timeout in milliseconds, or `undefined` for `runtime.defaultRunTimeout`. */
  timeoutMs: number | undefined;
  /** The retention in milliseconds, or `undefined` for `runtime.defaultRetention`. */
  retentionMs: number | undefined;
  concurrency: number | undefined;
  autoApprove: readonly string[];
  /** The class. The executor creates an instance of it for each run. */
  target: WorkflowClass;
  /**
   * Milestone 7: the module of a built-in workflow. The router starts it only for a request
   * with the same `managedBy`, and lists it to no caller.
   */
  managedBy?: 'browser';
}

/** A built-in workflow of a module. Its name starts with `zelkova.`, so it never matches the name of an application workflow. */
export interface BuiltInWorkflow {
  target: WorkflowClass;
  managedBy: 'browser';
}

/** The workflows of the application, by name. */
export interface WorkflowRegistry {
  get(name: string): WorkflowDefinition | undefined;
  all(): readonly WorkflowDefinition[];
  /** The permissions that the workflows declare, for access management. */
  declared(): DeclaredPermissions;
}

export interface DefineWorkflowsOptions {
  /**
   * The name of each tool in the tools registry. If it is set, each `autoApprove`
   * entry must name one of the tools. The tools module (issue #16) supplies the names.
   */
  tools?: ReadonlySet<string>;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
  /** The built-in workflows of the modules, such as `zelkova.browser.check-session`. */
  builtIns?: readonly BuiltInWorkflow[];
}

/**
 * Runs the startup checks of the runtime on each workflow class, and returns the registry.
 * @throws {ZelkovaError} with the code `invalid_input` if a check finds a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export function defineWorkflows(classes: readonly WorkflowClass[], options: DefineWorkflowsOptions = {}): WorkflowRegistry {
  const out = options.out ?? standardOutput;
  const problems: string[] = [];
  const byName = new Map<string, WorkflowDefinition>();

  const entries: Array<{ target: WorkflowClass; managedBy?: 'browser' }> = [...classes.map((target) => ({ target })), ...(options.builtIns ?? [])];
  for (const { target, managedBy } of entries) {
    const opts = workflowOptionsOf(target);
    if (opts === undefined) {
      problems.push(`The class "${target.name}" has no @Workflow decorator.`);
      continue;
    }
    const label = typeof opts.name === 'string' ? `The workflow "${opts.name}"` : `The workflow of the class "${target.name}"`;
    const before = problems.length;

    const builtInName = managedBy !== undefined && typeof opts.name === 'string' && opts.name.startsWith('zelkova.') && isWorkflowName(opts.name);
    if (typeof opts.name !== 'string' || !(builtInName || isValidName(opts.name))) {
      problems.push(`${label} has a name that does not match ^[a-z][a-z0-9_-]{0,62}$.`);
    } else if (byName.has(opts.name)) {
      problems.push(`Two workflows have the name "${opts.name}".`);
    }
    if (typeof opts.description !== 'string' || opts.description.trim() === '') {
      problems.push(`${label} has no description.`);
    }
    if (!Number.isSafeInteger(opts.version) || opts.version < 1) {
      problems.push(`${label} has the version ${String(opts.version)}. A version must be a positive integer.`);
    }
    const permissions = Array.isArray(opts.permissions) ? opts.permissions : [];
    if (!Array.isArray(opts.permissions)) problems.push(`${label} has no permissions list.`);
    for (const permission of permissions) {
      if (typeof permission !== 'string' || !isPermission(permission)) {
        problems.push(`${label} declares the permission "${String(permission)}", which is not <namespace>:<action>.`);
      }
    }
    const answerPermissions = Array.isArray(opts.answerPermissions) ? opts.answerPermissions : [];
    if (opts.answerPermissions !== undefined && !Array.isArray(opts.answerPermissions)) {
      problems.push(`${label} has an answerPermissions value that is not a list.`);
    }
    for (const permission of answerPermissions) {
      if (typeof permission !== 'string' || !isPermission(permission)) {
        problems.push(`${label} declares the answer permission "${String(permission)}", which is not <namespace>:<action>.`);
      }
    }

    let inputSchema: object = {};
    if (!isZodSchema(opts.input)) {
      problems.push(`${label} has an input that is not a zod schema.`);
    } else {
      try {
        inputSchema = z.toJSONSchema(opts.input, { io: 'input' });
      } catch (error) {
        problems.push(`${label} has an input schema that JSON Schema cannot express: ${(error as Error).message}`);
      }
    }
    if (opts.output !== undefined && !isZodSchema(opts.output)) {
      problems.push(`${label} has an output that is not a zod schema.`);
    }

    const { diagram, problems: sectionProblems } = workflowDiagram(target.prototype.run);
    for (const problem of sectionProblems) problems.push(`${label} has a section that its diagram cannot show. ${problem}`);

    const timeoutMs = durationOf(problems, label, 'timeout', opts.timeout);
    const retentionMs = durationOf(problems, label, 'retention', opts.retention);
    if (opts.concurrency !== undefined && (!Number.isSafeInteger(opts.concurrency) || opts.concurrency < 1)) {
      problems.push(`${label} has the concurrency ${String(opts.concurrency)}. It must be a whole number of 1 or more.`);
    }
    const autoApprove = opts.autoApprove ?? [];
    if (options.tools !== undefined) {
      for (const tool of autoApprove) {
        if (!options.tools.has(tool)) problems.push(`${label} auto-approves the tool "${tool}", which the tools registry does not have.`);
      }
    }

    if (problems.length > before) continue;
    byName.set(opts.name, {
      name: opts.name,
      description: opts.description,
      version: opts.version,
      permissions: [...permissions],
      answerPermissions: [...answerPermissions],
      input: opts.input,
      output: opts.output,
      inputSchema,
      diagram,
      timeoutMs,
      retentionMs,
      concurrency: opts.concurrency,
      autoApprove: [...autoApprove],
      target,
      ...(managedBy !== undefined ? { managedBy } : {}),
    });
  }

  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The workflows have problems:\n- ${problems.join('\n- ')}`, { problems });
  }
  for (const workflow of byName.values()) {
    for (const tool of workflow.autoApprove) {
      writeLine(out, 'runtime', 'info', 'A workflow exempts a tool from approval.', { workflow: workflow.name, tool });
    }
  }

  const all = [...byName.values()];
  const declared = new Map<Permission, string[]>();
  for (const workflow of all) {
    // A permission that only a wait uses needs a declaration too. Then a role can grant it.
    for (const permission of new Set([...workflow.permissions, ...workflow.answerPermissions])) {
      const users = declared.get(permission) ?? [];
      users.push(`workflow:${workflow.name}`);
      declared.set(permission, users);
    }
  }

  return {
    get: (name) => byName.get(name),
    all: () => all,
    declared: () => ({ all: () => declared }),
  };
}

/** The workflow as the API shows it. */
export function workflowView({ name, description, version, inputSchema, diagram }: WorkflowDefinition): StartableWorkflow {
  return { name, description, version, inputSchema, ...(diagram !== undefined ? { diagram } : {}) };
}

function isZodSchema(value: unknown): value is z.ZodType {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as z.ZodType).safeParse === 'function';
}

function durationOf(problems: string[], label: string, field: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  try {
    const ms = parseDuration(value);
    if (ms >= 1) return ms;
  } catch {
    // The problem below reports the value.
  }
  problems.push(`${label} has the ${field} "${String(value)}", which is not a duration longer than 0ms.`);
  return undefined;
}
