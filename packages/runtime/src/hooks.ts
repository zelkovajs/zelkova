import type { AccountId, Caller, Permission, RunId } from '@zelkovajs/contracts';

/**
 * Who may answer a wait. Matches `run_waits.answerable_by`.
 *
 * SPECS.md puts this type in access management, section "Access management", part
 * "2. Public interface". Access management adds it with `mayAnswer` in milestone 2.
 * Until then the runtime holds this copy, so that `WaitOptions` and `RunHooks` compile.
 */
export type AnswerRule =
  ({ starter: true } | { permission: Permission; excludeStarter?: boolean })
  & { humanOnly?: boolean }; // set by the runtime on every approval wait for an action tool

/**
 * `ctx.tools`. The tools module (issue #16) implements it and gives it the types of
 * its `Registry`. The runtime holds only this untyped shape, so the runtime does not
 * import the tools module, and the tools module can import `RunHooks` from the runtime.
 */
export interface ToolCaller {
  call(name: string, input: unknown): Promise<unknown>;
}

/**
 * What the tools module and the LLM provider need from the runtime. Copied from
 * SPECS.md, section "Tools, data contexts, and adapters", part "2. Public interface".
 * Only those two modules may use it. The executor (issue #15) implements it.
 */
export interface RunHooks {
  current(): { runId: RunId; accountId: AccountId; caller: Caller; step: string | null; signal: AbortSignal };
  markUnsafe(): Promise<void>;                                  // records the call in run_unsafe_calls and commits, before the tool runs
  approval(question: string, answerable: AnswerRule): Promise<{ approve: boolean; note?: string }>;
  restrictModels(models: readonly string[]): Promise<void>;     // narrows runs.restricted_models
  restrictedModels(): Promise<readonly string[] | null>;        // read fresh from the run; for the LLM provider
  subStep<T>(name: string, fn: () => Promise<T>): Promise<T>;   // a step named under a model call; for the LLM provider's turns and tool calls
  reserveStep(name: string): void;                              // reserves a name in the run, as ctx.step does; throws internal for a used name
  autoApproved(tool: string): boolean;                          // from the workflow's autoApprove
}
