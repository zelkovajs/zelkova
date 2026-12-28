import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode } from '../contracts/index.js';
import type { ModelAdapter, ModelResponse } from '@zelkovajs/adapter-kit/contracts';
import { runHooks } from '../runtime/index.js';

/** One answer of a scripted model. */
export type ScriptedTurn = { text: string } | { toolCalls: Array<{ name: string; input: unknown }> } | { error: ErrorCode };

/**
 * A model adapter that returns its turns in order to the calls that arrive, with token
 * counts of zero. A call after the last turn throws `internal` and names the step, so an
 * extra model call fails the test.
 */
export function scriptedLlm(turns: readonly ScriptedTurn[]): ModelAdapter {
  const script = [...turns];
  let calls = 0;
  return {
    capabilities: { tools: true, structuredOutput: false, contextTokens: 200_000, images: true },
    async open() {},
    async close() {},
    async complete(): Promise<ModelResponse> {
      calls += 1;
      const turn = script[calls - 1];
      const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      if (turn === undefined) {
        const step = currentStep();
        throw new ZelkovaError(
          'internal',
          `The scripted model has ${script.length} turns, and call ${calls} arrived after the end of the script` +
            (step !== null ? `, in the step "${step}".` : '.'),
          step !== null ? { step } : undefined,
        );
      }
      if ('error' in turn) throw new ZelkovaError(turn.error, `The scripted model returns the error ${turn.error} at call ${calls}.`);
      if ('toolCalls' in turn) {
        return {
          content: turn.toolCalls.map((call, i) => ({ type: 'tool_call', id: `call_${calls}_${i + 1}`, name: call.name, input: call.input })),
          stopReason: 'tool_calls',
          usage,
        };
      }
      return { content: [{ type: 'text', text: turn.text }], stopReason: 'end', usage };
    },
  };
}

function currentStep(): string | null {
  try {
    return runHooks.current().step;
  } catch {
    return null;
  }
}
