import type { AnswerRule } from '../access/index.js';
import type { AccountId, Caller, RestrictedContextRead, RunId } from '../contracts/index.js';

/**
 * `ctx.tools`. The tools module (issue #16) implements it and gives it the types of
 * its `Registry`. The runtime holds only this untyped shape, so the runtime does not
 * import the tools module, and the tools module can import `RunHooks` from the runtime.
 */
export interface ToolCaller {
  call(name: string, input: unknown): Promise<unknown>;
}

/** What `RunHooks.approval` returns. */
export interface ApprovalAnswer {
  approve: boolean;
  note?: string;
  /** The account that answered the wait. */
  approver: AccountId;
}

/** What `RunHooks.restriction` returns: `runs.restricted_models` and `runs.restricted_contexts`. */
export interface Restriction {
  models: readonly string[];
  contexts: readonly RestrictedContextRead[];
}

/**
 * What the tools module, with the tool loop of a model, needs from the runtime. Copied from
 * SPECS.md, section "Tools, data contexts, and adapters", part "2. Public interface".
 * Only that module may use it. The executor (issue #15) implements it.
 * `markUnsafe` takes the tool name, for the `tool` column of `run_unsafe_calls`. The
 * spec gives it no parameter, so the parameter is an addition. `approval` takes the
 * name of the wait, and returns the account that answered it. That is an addition too.
 * `current` returns the workflow name, which the tool loop gives to the LLM provider
 * for the usage records, as the spec states.
 */
export interface RunHooks {
  current(): { runId: RunId; accountId: AccountId; caller: Caller; workflow: string; step: string | null; signal: AbortSignal };
  markUnsafe(tool: string): Promise<void>;                                 // records the call in run_unsafe_calls and commits, before the tool runs
  approval(name: string, question: string, answerable: AnswerRule): Promise<ApprovalAnswer>; // opens the wait `name` with humanOnly
  restrictModels(context: string, models: readonly string[]): Promise<void>; // narrows runs.restricted_models; adds the context to runs.restricted_contexts
  restriction(): Promise<Restriction | null>;                   // read fresh from the run; null before a restricted read; the tool loop gives it to the LLM provider
  subStep<T>(name: string, fn: () => Promise<T>): Promise<T>;   // a step named under a model call; for the turns and tool calls of the tool loop
  reserveStep(name: string): void;                              // reserves a name in the run, as ctx.step does; throws internal for a used name
  autoApproved(tool: string): boolean;                          // from the workflow's autoApprove
}
