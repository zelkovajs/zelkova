import type { z } from 'zod';

import type { AnswerRule } from '../access/index.js';
import type { AccountId, Permission, RunId } from '../contracts/index.js';
import type { GenerateRequest } from '../llm/index.js';
import type { ToolCaller as RuntimeToolCaller } from '../runtime/index.js';

// The types in this file are copied from SPECS.md, section "Tools, data contexts, and
// adapters", part "2. Public interface", file `@zelkovajs/tools`. `Registry.contexts`,
// `ToolName`, `ToolInput`, `ToolOutput`, `OperationTool`, `ToolClass`, `ToolHandler`,
// `ModelToolDefinition`, `ModelToolCheck`, `ModelToolResult`, `ModelRunOptions` and the
// third parameter of `ModelToolSet.run` are additions.

export type Effect = 'read' | 'action';

export interface ToolOptions<I extends z.ZodTypeAny, O extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;                       // ^[a-z][a-z0-9_]{0,62}$, unique in the registry
  description: string;                // shown to models; at most 1,024 characters
  input: I;
  output?: O;
  permissions: readonly Permission[];
  effect: Effect;                     // required: there is no default
  repeatSafe?: boolean;               // default true; false only for action tools
}

/** What a tool's handle method receives besides its input. */
export interface ToolContext {
  readonly runId: RunId;
  readonly accountId: AccountId;      // the run's starter, for row-level rules
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;    // the enclosing step's key, plus ':' and the tool name
}

/** The instance side of a class tool. The tools module calls `handle` for each call. */
export interface ToolHandler {
  handle(input: never, ctx: ToolContext): unknown;
}

/** A class that `@Tool` decorated. Its constructor takes only `@Context` parameters. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tool class takes its data contexts as constructor parameters.
export type ToolClass = abstract new (...args: any[]) => ToolHandler;

export interface ModelToolOptions {
  /** Who may approve this model call's action calls. Default: the run's starter. humanOnly is always set. */
  approval?: GenerateRequest['approval'];
}

/** One tool as a model sees it. */
export interface ModelToolDefinition {
  name: string;
  description: string;
  /** The input schema of the tool as JSON Schema. */
  inputSchema: object;
}

/** What `ModelToolSet.check` returns. */
export type ModelToolCheck =
  | { ok: true; approval: { question: string; rule: AnswerRule } | null }
  | { ok: false; error: { code: 'invalid_input' | 'permission_denied' | 'not_found'; message: string } };

/** What `ModelToolSet.run` returns. */
export type ModelToolResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: 'invalid_input' | 'permission_denied' | 'not_found' | 'approval_refused'; message: string } };

/** The options of `ModelToolSet.run`. */
export interface ModelRunOptions {
  /** The account that approved the call, for the `tool.call` entry. */
  approver?: AccountId;
}

/** Used by the tool loop to offer tools to a model. It calls each method inside a saved sub-step of its own. */
export interface ModelToolSet {
  definitions: ReadonlyArray<ModelToolDefinition>;
  /** Validates the call and checks permission, and says whether a person must approve it first.
   *  Never throws for a problem the model can act on; returns it as the tool's result instead. */
  check(name: string, input: unknown): Promise<ModelToolCheck>;
  /** Runs a call that passed check and, where one was needed, was approved. */
  run(name: string, input: unknown, options?: ModelRunOptions): Promise<ModelToolResult>;
}

/** A tool that only exposes one context operation. `fromOperation` makes it. */
export interface OperationTool<N extends string = string, O extends string = string> {
  readonly kind: 'operation';
  /** `<context>.<operation>`. */
  readonly operation: O;
  readonly name: N;
  readonly description: string;
  /** Default true. Set false only on an action tool that must never run twice. */
  readonly repeatSafe?: boolean;
}

/** One entry of the tool registry: a `fromOperation` tool or a `@Tool` class. */
export type ToolDefinition = OperationTool | ToolClass;

/**
 * Filled in by the application, so ctx.tools.call is typed:
 *  declare module '@zelkovajs/core' { interface Registry { tools: typeof tools } }
 * Add `contexts: { crm: CrmContext }` as well, and the input of each `fromOperation`
 * tool gets the type of its operation's input.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- the application fills it in by declaration merging.
export interface Registry {}

type RegisteredTools = Registry extends { tools: infer T extends readonly unknown[] } ? T[number] : never;
type RegisteredContexts = Registry extends { contexts: infer C } ? C : object;

/**
 * The name of each registered tool, or `string` while the application has not filled in
 * `Registry`. The type of a class tool does not hold its name. So a registry with a
 * class tool makes this type `string`, and the input of a class tool is `unknown`.
 */
export type ToolName = [RegisteredTools] extends [never]
  ? string
  : RegisteredTools extends { name: infer N extends string } ? N : never;

type ToolOf<N> = Extract<RegisteredTools, { name: N }>;

type OperationInput<O> = O extends `${infer C}.${infer M}`
  ? C extends keyof RegisteredContexts
    ? M extends keyof RegisteredContexts[C]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any return type and any second parameter match.
      ? RegisteredContexts[C][M] extends (input: infer I, ...rest: any[]) => any ? I : unknown
      : unknown
    : unknown
  : unknown;

/** The input of a tool: the input of its operation when `Registry.contexts` names the context, else `unknown`. */
export type ToolInput<N> = [ToolOf<N>] extends [never]
  ? unknown
  : ToolOf<N> extends { operation: infer O } ? OperationInput<O> : unknown;

/**
 * The result of a tool. It is `unknown`: a `partial` operation wraps its value as a
 * `PartialResult`, and its type does not show that.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the parameter keeps the shape of the spec.
export type ToolOutput<N> = unknown;

export interface ToolCaller {
  call<N extends ToolName>(name: N, input: ToolInput<N>): Promise<ToolOutput<N>>;
}

export type { RuntimeToolCaller };

/** What `describe()` returns, for the console's Data contexts page. */
export interface ToolsDescription {
  contexts: Array<{ name: string; restrictedModels: readonly string[] | null; adapters: readonly string[];
                    operations: Array<{ name: string; permissions: readonly Permission[]; effect: 'read' | 'write'; onSourceFailure: 'fail' | 'partial' }> }>;
  tools: Array<{ name: string; description: string; effect: Effect; permissions: readonly Permission[]; repeatSafe: boolean }>;
}

export interface ToolsModule {
  caller(): ToolCaller;                                     // becomes ctx.tools
  forModel(names: readonly string[], options?: ModelToolOptions): ModelToolSet;
  /** For the console's Data contexts page; read-only. */
  describe(): ToolsDescription;
}
