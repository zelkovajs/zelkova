import { z } from 'zod';

import { ZelkovaError, systemClock, toZelkovaError } from '../contracts/index.js';
import type { AccountId, Caller, Clock, ErrorCode } from '../contracts/index.js';
import type { AccessManagement, AnswerRule } from '../access/index.js';
import { withCallScope } from '../data/index.js';
import type { CallScope, DataModule } from '../data/index.js';
import type { Logger } from '../logger/index.js';
import type { RunHooks } from '../runtime/index.js';

import type { ToolEntry, ToolRegistry } from './registry.js';
import { resolveToolSettings } from './settings.js';
import type { ToolSettingsInput } from './settings.js';
import type {
  ModelToolCheck,
  ModelToolDefinition,
  ModelToolOptions,
  ModelToolResult,
  ModelToolSet,
  RuntimeToolCaller,
  ToolCaller,
  ToolContext,
  ToolHandler,
  ToolsModule,
} from './types.js';

/** The most characters of an unknown tool name in a `tool.call` entry. */
const NAME_MAX = 256;

export interface ToolsOptions {
  tools: ToolRegistry;
  /** The data contexts of the instance, from `createData`. */
  data: DataModule;
  /** Access management, for the permission check of each call. */
  access: Pick<AccessManagement, 'require'>;
  /**
   * The hooks of the runtime. The tools module reads the current run and step through
   * them, records each call of a `repeatSafe: false` tool, and reads the `autoApprove`
   * list of the workflow.
   */
  hooks: Pick<RunHooks, 'current' | 'markUnsafe' | 'autoApproved'>;
  /** The logger, for the `tool.call` entries. */
  logger: Pick<Logger, 'write'>;
  settings?: ToolSettingsInput;
  clock?: Clock;
}

/** Starts the tools module. Its `caller()` becomes `ctx.tools`. */
export function createTools(options: ToolsOptions): ToolsModule {
  const { tools, data, access, hooks, logger } = options;
  const settings = resolveToolSettings(options.settings);
  const clock = options.clock ?? systemClock;

  // Tools are singletons, as contexts are. Each @Context parameter gets the proxy of its context.
  const handlers = new Map<string, ToolHandler>();
  for (const tool of tools.all()) {
    if (tool.target === undefined) continue;
    const args: unknown[] = [];
    for (const [index, context] of tool.target.contexts) args[index] = data.context(context);
    handlers.set(tool.name, new (tool.target.cls as unknown as new (...a: unknown[]) => ToolHandler)(...args));
  }

  /** Finds the tool, and checks its input and its permissions. Each problem throws. */
  async function admit(name: string, input: unknown, caller: Caller, offered?: ReadonlySet<string>): Promise<{ tool: ToolEntry; data: unknown }> {
    const tool = offered === undefined || offered.has(name) ? tools.get(name) : undefined;
    if (tool === undefined) throw new ZelkovaError('invalid_input', `The tool "${name}" does not exist.`, { tool: name });
    const parsed = tool.input.safeParse(input);
    if (!parsed.success) {
      throw new ZelkovaError('invalid_input', `The input of the tool "${name}" is not valid:\n${z.prettifyError(parsed.error)}`, {
        tool: name,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code })),
      });
    }
    await access.require(caller, tool.permissions, { attempt: `tool:${name}` });
    return { tool, data: parsed.data };
  }

  /** Writes the `tool.call` entry of one call. */
  function logCall(entry: {
    name: string;
    input: unknown;
    startedAt: number;
    errorCode: ErrorCode | undefined;
    effect: string | undefined;
    run: ReturnType<RunHooks['current']> | undefined;
    model: boolean;
    approver?: AccountId | undefined;
  }): void {
    const { name, errorCode, effect, run } = entry;
    try {
      logger.write({
        kind: 'tool.call',
        name: name.slice(0, NAME_MAX),
        outcome: errorCode === undefined ? 'ok' : 'error',
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(run !== undefined ? { runId: run.runId, accountId: run.accountId } : {}),
        durationMs: Math.max(0, clock.now().getTime() - entry.startedAt),
        meta: {
          model: entry.model,
          ...(effect !== undefined ? { effect } : {}),
          ...(run !== undefined ? { via: run.caller.via.kind } : {}),
          ...(entry.approver !== undefined ? { approver: entry.approver } : {}),
        },
        // The input can hold organization data, so it goes in `data`, which the logger encrypts.
        data: { input: entry.input },
      });
    } catch {
      // A log entry never fails the call that caused it.
    }
  }

  /**
   * A full tool call, from the check of the step to the tool call entry. A workflow call
   * and the run of a model's call use it. For a model, `offered` holds the tools of its
   * tool set, and a result over the size limit is `invalid_input`.
   */
  async function invoke(
    name: string,
    input: unknown,
    model?: { offered: ReadonlySet<string>; approver: AccountId | undefined },
  ): Promise<unknown> {
    const startedAt = clock.now().getTime();
    let errorCode: ErrorCode | undefined;
    let effect: string | undefined;
    let run: ReturnType<RunHooks['current']> | undefined;
    try {
      run = hooks.current();
      // 1. A tool call is a side effect, so it runs only inside a step.
      if (run.step === null) {
        throw new ZelkovaError('internal', `The workflow called the tool "${name}" outside a step. Call a tool only inside ctx.step.`, {
          tool: name,
        });
      }
      const step = run.step;
      // 2 and 3. The tool, its input and its permissions. For a model, `run` checks the
      // permissions again, because roles can change while the run waits for an approval.
      const { tool, data: parsed } = await admit(name, input, run.caller, model?.offered);
      effect = tool.effect;
      // 4. A tool that must never run twice: the record commits before anything else happens.
      if (!tool.repeatSafe) await hooks.markUnsafe(name);
      // 5. The handler, in a call scope that records the effect of the tool.
      const scope: CallScope = {
        tool: name,
        effect: tool.effect,
        caller: run.caller,
        runId: run.runId,
        accountId: run.accountId,
        signal: run.signal,
        idempotencyKey: `${run.runId}:${step}:${name}`,
      };
      const handler = handlers.get(name);
      const value = await withCallScope(scope, () => {
        if (handler === undefined) return data.call(tool.operation!, parsed);
        const ctx: ToolContext = { runId: scope.runId, accountId: scope.accountId, signal: scope.signal, idempotencyKey: scope.idempotencyKey };
        return Promise.resolve((handler.handle as (input: unknown, ctx: ToolContext) => unknown).call(handler, parsed, ctx));
      });
      // The operation of a `fromOperation` tool checks its own output.
      if (handler !== undefined && tool.output !== undefined && !tool.output.safeParse(value).success) {
        throw new ZelkovaError('internal', `The result of the tool "${name}" does not match its output schema.`, { tool: name });
      }
      checkSize(name, value, settings.maxResultBytes, model !== undefined);
      return value;
    } catch (error) {
      errorCode = toZelkovaError(error).code;
      throw error;
    } finally {
      // 6. One `tool.call` entry for each call, also for a refused call.
      logCall({ name, input, startedAt, errorCode, effect, run, model: model !== undefined, approver: model?.approver });
    }
  }

  function call(name: string, input: unknown): Promise<unknown> {
    return invoke(name, input);
  }

  function forModel(names: readonly string[], options: ModelToolOptions = {}): ModelToolSet {
    const offered = new Set<string>();
    const definitions: ModelToolDefinition[] = [];
    for (const name of names) {
      if (offered.has(name)) continue;
      const tool = tools.get(name);
      if (tool === undefined) {
        throw new ZelkovaError('invalid_input', `The model call offers the tool "${name}", which the tool registry does not have.`, {
          tool: name,
        });
      }
      offered.add(name);
      definitions.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
    }
    const from = options.approval?.from;
    // A person always approves an action call of a model.
    const rule: AnswerRule =
      from === undefined
        ? { starter: true, humanOnly: true }
        : { permission: from.permission, ...(from.excludeStarter !== undefined ? { excludeStarter: from.excludeStarter } : {}), humanOnly: true };

    return {
      definitions,
      async check(name, input): Promise<ModelToolCheck> {
        const startedAt = clock.now().getTime();
        let run: ReturnType<RunHooks['current']> | undefined;
        let effect: string | undefined = offered.has(name) ? tools.get(name)?.effect : undefined;
        try {
          run = hooks.current();
          const { tool, data: parsed } = await admit(name, input, run.caller, offered);
          effect = tool.effect;
          // A read tool, and an action tool in the workflow's autoApprove, need no approval.
          if (tool.effect === 'read' || hooks.autoApproved(name)) return { ok: true, approval: null };
          return { ok: true, approval: { question: approvalQuestion(tool, parsed, settings.approvalInputPreview), rule } };
        } catch (error) {
          const problem = modelProblem(error);
          if (problem === undefined) throw error;
          // The tool does not run, so this entry is the one entry of the call.
          logCall({ name, input, startedAt, errorCode: problem.code, effect, run, model: true });
          return { ok: false, error: problem };
        }
      },
      async run(name, input, runOptions = {}): Promise<ModelToolResult> {
        try {
          return { ok: true, value: await invoke(name, input, { offered, approver: runOptions.approver }) };
        } catch (error) {
          // The step retries the other errors, for example `source_unavailable` and `timeout`.
          const problem = modelProblem(error);
          if (problem === undefined) throw error;
          return { ok: false, error: problem };
        }
      },
    };
  }

  const caller = { call } as ToolCaller;

  return {
    caller: () => caller,
    forModel,
    describe() {
      // `GET /v1/admin/contexts` returns this result as it is, so it orders both lists by name.
      const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      return {
        contexts: [...data.contexts.all()].sort(byName).map((context) => ({
          name: context.name,
          restrictedModels: context.restrictedModels !== null ? [...context.restrictedModels] : null,
          adapters: [...context.adapters],
          operations: [...context.operations.values()].map((operation) => ({
            name: operation.name,
            permissions: [...operation.permissions],
            effect: operation.effect,
            onSourceFailure: operation.onSourceFailure,
          })),
        })),
        tools: [...tools.all()].sort(byName).map((tool) => ({
          name: tool.name,
          description: tool.description,
          effect: tool.effect,
          permissions: [...tool.permissions],
          repeatSafe: tool.repeatSafe,
        })),
      };
    },
  };
}

/**
 * The `tools` option of `memoryExecutor` and `dbosExecutor`: it gives each run the
 * caller of the tools module as `ctx.tools`.
 */
export function runtimeTools(module: ToolsModule): () => RuntimeToolCaller {
  return () => module.caller() as unknown as RuntimeToolCaller;
}

/** Gives `ctx.tools` of a workflow the types of the application's `Registry`. */
export function typedTools(tools: RuntimeToolCaller): ToolCaller {
  return tools as unknown as ToolCaller;
}

/**
 * Checks that the JSON text of a tool result is at most `max` bytes. For a workflow, a
 * larger result is `internal`. For a model, it is `invalid_input`, so the model can ask
 * for less.
 */
function checkSize(name: string, value: unknown, max: number, model: boolean): void {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ZelkovaError('internal', `The tool "${name}" returned a value that is not JSON.`, { tool: name });
  }
  const bytes = Buffer.byteLength(text ?? 'null', 'utf8');
  if (bytes > max) {
    const message = model
      ? `The result of the tool "${name}" has ${bytes} bytes. The limit is ${max} bytes. Call the tool again with a narrower input, so that it returns less.`
      : `The tool "${name}" returned ${bytes} bytes. The limit is tools.maxResultBytes, ${max} bytes.`;
    throw new ZelkovaError(model ? 'invalid_input' : 'internal', message, { tool: name, bytes });
  }
}

/** The errors that go back to a model as the result of its tool call. The step handles the other errors. */
const MODEL_PROBLEMS: ReadonlySet<ErrorCode> = new Set(['invalid_input', 'permission_denied', 'not_found']);

/** The result for a model, or `undefined` if the error must throw. */
function modelProblem(error: unknown): { code: 'invalid_input' | 'permission_denied' | 'not_found'; message: string } | undefined {
  if (!(error instanceof ZelkovaError) || !MODEL_PROBLEMS.has(error.code)) return undefined;
  return { code: error.code as 'invalid_input' | 'permission_denied' | 'not_found', message: error.message };
}

/**
 * The question of the approval of a model's action call. It names the tool, quotes its
 * description, and shows the input as indented JSON. If the JSON text is longer than
 * `preview` characters, the question shows only the start, and states the cut. The text
 * ends with a sentence that asks for the approval.
 */
export function approvalQuestion(tool: { name: string; description: string }, input: unknown, preview: number): string {
  let json: string;
  try {
    json = JSON.stringify(input, null, 2) ?? 'null';
  } catch {
    json = String(input);
  }
  const shown = json.length > preview ? json.slice(0, preview) : json;
  // A fence longer than each backtick run in the text keeps the text inside the block.
  const longest = Math.max(0, ...(shown.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const quote = tool.description
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const lines = [
    `The model asks to call the action tool \`${tool.name}\`. The description of the tool is:`,
    '',
    quote,
    '',
    'The input of the call is:',
    '',
    `${fence}json`,
    shown,
    fence,
  ];
  if (shown.length < json.length) {
    lines.push('', `The input has ${json.length} characters. This question shows only the first ${preview} characters.`);
  }
  lines.push('', 'Do you approve this call?');
  return lines.join('\n');
}
