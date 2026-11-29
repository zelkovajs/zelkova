import type { Permission } from '../contracts/index.js';
import type { ToolCaller as RuntimeToolCaller } from '../runtime/index.js';

// The types in this file are copied from SPECS.md, section "Tools, data contexts, and
// adapters", part "2. Public interface", file `@zelkovajs/tools`. Milestone 1 builds
// the tools that `fromOperation` makes. `@Tool`, `@Context`, `ToolContext` and
// `repeatSafe` arrive in milestone 2. `forModel` and `ModelToolSet` arrive in
// milestone 3. `ModelToolOptions` is here already, because `@zelkovajs/llm` uses it. `Registry.contexts`, `ToolName`,
// `ToolInput`, `ToolOutput` and `OperationTool` are additions.

export type Effect = 'read' | 'action';

export interface ModelToolOptions {
  /** Who may approve this model call's action calls. Default: the run's starter. humanOnly is always set. */
  approval?: { from?: { permission: Permission; excludeStarter?: boolean } };
}

/** A tool that only exposes one context operation. `fromOperation` makes it. */
export interface OperationTool<N extends string = string, O extends string = string> {
  readonly kind: 'operation';
  /** `<context>.<operation>`. */
  readonly operation: O;
  readonly name: N;
  readonly description: string;
}

/** One entry of the tool registry. Class tools arrive in milestone 2. */
export type ToolDefinition = OperationTool;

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

/** The name of each registered tool, or `string` while the application has not filled in `Registry`. */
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
  /** For the console's Data contexts page; read-only. */
  describe(): ToolsDescription;
}
