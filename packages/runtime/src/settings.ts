import { ZelkovaError, parseDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts';

/**
 * The settings of SPECS.md, section "Router and runs", part "6. Configuration", that
 * this milestone reads.
 */
export interface RuntimeSettingsInput {
  /** `runtime.maxRunning`: the most runs that execute on this instance at once. */
  maxRunning?: number;
  /** `runtime.defaultRunTimeout`. */
  defaultRunTimeout?: Duration;
  /** `runtime.defaultStepTimeout`. */
  defaultStepTimeout?: Duration;
  /** `runtime.defaultRetry`: the retries of a step that gives no `retry` option. */
  defaultRetry?: { attempts?: number; initial?: Duration; max?: Duration };
  /** `runtime.maxStepResultBytes`: the largest step result, as JSON. */
  maxStepResultBytes?: number;
  /** `runtime.defaultRetention`. */
  defaultRetention?: Duration;
  /** `runtime.maxInputBytes`. */
  maxInputBytes?: number;
  /** `router.startRate`: runs per minute per account per instance. */
  startRate?: number;
}

/** The settings after `resolveRuntimeSettings` parsed them. */
export interface RuntimeSettings {
  maxRunning: number;
  defaultRunTimeoutMs: number;
  defaultStepTimeoutMs: number;
  defaultRetry: { attempts: number; initialMs: number; maxMs: number };
  maxStepResultBytes: number;
  defaultRetentionMs: number;
  maxInputBytes: number;
  startRate: number;
}

export const RUNTIME_SETTING_DEFAULTS = {
  maxRunning: 10,
  defaultRunTimeout: '1h',
  defaultStepTimeout: '5m',
  defaultRetry: { attempts: 3, initial: '1s', max: '5m' },
  maxStepResultBytes: 4 * 1024 * 1024,
  defaultRetention: '30d',
  maxInputBytes: 1024 * 1024,
  startRate: 60,
} as const satisfies Required<RuntimeSettingsInput>;

type Retry = Required<NonNullable<RuntimeSettingsInput['defaultRetry']>>;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveRuntimeSettings(input: RuntimeSettingsInput = {}): RuntimeSettings {
  const retry: Retry = { ...RUNTIME_SETTING_DEFAULTS.defaultRetry, ...input.defaultRetry };
  const initialMs = positiveDuration('runtime.defaultRetry.initial', retry.initial);
  const maxMs = positiveDuration('runtime.defaultRetry.max', retry.max);
  if (maxMs < initialMs) {
    throw new ZelkovaError('invalid_input', 'The setting runtime.defaultRetry.max must not be shorter than runtime.defaultRetry.initial.', {
      setting: 'runtime.defaultRetry.max',
    });
  }
  return {
    maxRunning: positiveInteger('runtime.maxRunning', input.maxRunning ?? RUNTIME_SETTING_DEFAULTS.maxRunning),
    defaultRunTimeoutMs: positiveDuration(
      'runtime.defaultRunTimeout',
      input.defaultRunTimeout ?? RUNTIME_SETTING_DEFAULTS.defaultRunTimeout,
    ),
    defaultStepTimeoutMs: positiveDuration(
      'runtime.defaultStepTimeout',
      input.defaultStepTimeout ?? RUNTIME_SETTING_DEFAULTS.defaultStepTimeout,
    ),
    defaultRetry: { attempts: positiveInteger('runtime.defaultRetry.attempts', retry.attempts), initialMs, maxMs },
    maxStepResultBytes: positiveInteger(
      'runtime.maxStepResultBytes',
      input.maxStepResultBytes ?? RUNTIME_SETTING_DEFAULTS.maxStepResultBytes,
    ),
    defaultRetentionMs: positiveDuration(
      'runtime.defaultRetention',
      input.defaultRetention ?? RUNTIME_SETTING_DEFAULTS.defaultRetention,
    ),
    maxInputBytes: positiveInteger('runtime.maxInputBytes', input.maxInputBytes ?? RUNTIME_SETTING_DEFAULTS.maxInputBytes),
    startRate: positiveInteger('router.startRate', input.startRate ?? RUNTIME_SETTING_DEFAULTS.startRate),
  };
}

export function positiveInteger(setting: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be a whole number of 1 or more.`, { setting });
  }
  return value;
}

export function positiveDuration(setting: string, value: string): number {
  let ms: number;
  try {
    ms = parseDuration(value);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} is not valid: ${(error as Error).message}`, { setting });
  }
  if (ms < 1) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be longer than 0ms.`, { setting });
  }
  return ms;
}
