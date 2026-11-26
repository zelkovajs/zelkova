import { ZelkovaError, isValidName, parseDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts';

/** The settings of SPECS.md, section "LLM provider", part "6. Configuration", that milestone 1 reads. */
export interface LlmSettingsInput {
  /** `llm.defaultModel`: a registered model name. */
  defaultModel?: string;
  /** `llm.defaultMaxOutputTokens`. */
  defaultMaxOutputTokens?: number;
  /** `llm.defaultMaxTurns`. */
  defaultMaxTurns?: number;
  /** `llm.callTimeout`: the timeout of one adapter call. */
  callTimeout?: Duration;
  /** `llm.retry.attempts`: the most adapter calls for one turn, the first call included. */
  retry?: { attempts?: number };
}

/** The settings after `resolveLlmSettings` parsed them. */
export interface LlmSettings {
  defaultModel: string;
  defaultMaxOutputTokens: number;
  defaultMaxTurns: number;
  callTimeoutMs: number;
  retry: { attempts: number };
}

export const LLM_SETTING_DEFAULTS = {
  defaultModel: 'default',
  defaultMaxOutputTokens: 4_096,
  defaultMaxTurns: 10,
  callTimeout: '120s',
  retry: { attempts: 3 },
} as const satisfies Required<LlmSettingsInput>;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveLlmSettings(input: LlmSettingsInput = {}): LlmSettings {
  const defaultModel = input.defaultModel ?? LLM_SETTING_DEFAULTS.defaultModel;
  if (typeof defaultModel !== 'string' || !isValidName(defaultModel)) {
    throw new ZelkovaError('invalid_input', 'The setting llm.defaultModel is not a valid model name.', { setting: 'llm.defaultModel' });
  }
  const callTimeout = input.callTimeout ?? LLM_SETTING_DEFAULTS.callTimeout;
  let callTimeoutMs: number;
  try {
    callTimeoutMs = parseDuration(callTimeout);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The setting llm.callTimeout is not valid: ${(error as Error).message}`, {
      setting: 'llm.callTimeout',
    });
  }
  if (callTimeoutMs < 1) {
    throw new ZelkovaError('invalid_input', 'The setting llm.callTimeout must be longer than 0ms.', { setting: 'llm.callTimeout' });
  }
  return {
    defaultModel,
    defaultMaxOutputTokens: positiveInteger(
      'llm.defaultMaxOutputTokens',
      input.defaultMaxOutputTokens ?? LLM_SETTING_DEFAULTS.defaultMaxOutputTokens,
    ),
    defaultMaxTurns: positiveInteger('llm.defaultMaxTurns', input.defaultMaxTurns ?? LLM_SETTING_DEFAULTS.defaultMaxTurns),
    callTimeoutMs,
    retry: { attempts: positiveInteger('llm.retry.attempts', input.retry?.attempts ?? LLM_SETTING_DEFAULTS.retry.attempts) },
  };
}

function positiveInteger(setting: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be a whole number of 1 or more.`, { setting });
  }
  return value;
}
