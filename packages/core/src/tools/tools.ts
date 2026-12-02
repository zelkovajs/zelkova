import { z } from 'zod';

import { ZelkovaError, systemClock, toZelkovaError } from '../contracts/index.js';
import type { Clock, ErrorCode } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import { withCallScope } from '../data/index.js';
import type { CallScope, DataModule } from '../data/index.js';
import type { Logger } from '../logger/index.js';
import type { RunHooks } from '../runtime/index.js';

import type { ToolRegistry } from './registry.js';
import { resolveToolSettings } from './settings.js';
import type { ToolSettingsInput } from './settings.js';
import type { RuntimeToolCaller, ToolCaller, ToolContext, ToolHandler, ToolsModule } from './types.js';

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
   * them, and records each call of a `repeatSafe: false` tool.
   */
  hooks: Pick<RunHooks, 'current' | 'markUnsafe'>;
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

  async function call(name: string, input: unknown): Promise<unknown> {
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
      // 2. The tool and its input.
      const tool = tools.get(name);
      if (tool === undefined) throw new ZelkovaError('invalid_input', `The tool "${name}" does not exist.`, { tool: name });
      effect = tool.effect;
      const parsed = tool.input.safeParse(input);
      if (!parsed.success) {
        throw new ZelkovaError('invalid_input', `The input of the tool "${name}" is not valid:\n${z.prettifyError(parsed.error)}`, {
          tool: name,
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code })),
        });
      }
      // 3. The permissions of the tool.
      await access.require(run.caller, tool.permissions, { attempt: `tool:${name}` });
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
        if (handler === undefined) return data.call(tool.operation!, parsed.data);
        const ctx: ToolContext = { runId: scope.runId, accountId: scope.accountId, signal: scope.signal, idempotencyKey: scope.idempotencyKey };
        return Promise.resolve((handler.handle as (input: unknown, ctx: ToolContext) => unknown).call(handler, parsed.data, ctx));
      });
      // The operation of a `fromOperation` tool checks its own output.
      if (handler !== undefined && tool.output !== undefined && !tool.output.safeParse(value).success) {
        throw new ZelkovaError('internal', `The result of the tool "${name}" does not match its output schema.`, { tool: name });
      }
      checkSize(name, value, settings.maxResultBytes);
      return value;
    } catch (error) {
      errorCode = toZelkovaError(error).code;
      throw error;
    } finally {
      // 6. One `tool.call` entry for each call, also for a refused call.
      try {
        logger.write({
          kind: 'tool.call',
          name: name.slice(0, NAME_MAX),
          outcome: errorCode === undefined ? 'ok' : 'error',
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(run !== undefined ? { runId: run.runId, accountId: run.accountId } : {}),
          durationMs: Math.max(0, clock.now().getTime() - startedAt),
          meta: {
            model: false,
            ...(effect !== undefined ? { effect } : {}),
            ...(run !== undefined ? { via: run.caller.via.kind } : {}),
          },
          // The input can hold organization data, so it goes in `data`, which the logger encrypts.
          data: { input },
        });
      } catch {
        // A log entry never fails the call that caused it.
      }
    }
  }

  const caller = { call } as ToolCaller;

  return {
    caller: () => caller,
    describe() {
      return {
        contexts: data.contexts.all().map((context) => ({
          name: context.name,
          restrictedModels: null,
          adapters: [...context.adapters],
          operations: [...context.operations.values()].map((operation) => ({
            name: operation.name,
            permissions: [...operation.permissions],
            effect: operation.effect,
            onSourceFailure: operation.onSourceFailure,
          })),
        })),
        tools: tools.all().map((tool) => ({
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

/** Checks that the JSON text of a tool result is at most `max` bytes. */
function checkSize(name: string, value: unknown, max: number): void {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ZelkovaError('internal', `The tool "${name}" returned a value that is not JSON.`, { tool: name });
  }
  const bytes = Buffer.byteLength(text ?? 'null', 'utf8');
  if (bytes > max) {
    throw new ZelkovaError('internal', `The tool "${name}" returned ${bytes} bytes. The limit is tools.maxResultBytes, ${max} bytes.`, {
      tool: name,
      bytes,
    });
  }
}
