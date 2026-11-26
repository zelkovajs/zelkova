import { ZelkovaError, parseDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts';

/**
 * The settings of SPECS.md, section "Router and runs", part "6. Configuration", that
 * this milestone reads. The executor (issue #15) adds the settings of execution.
 */
export interface RuntimeSettingsInput {
  /** `runtime.defaultRunTimeout`. */
  defaultRunTimeout?: Duration;
  /** `runtime.defaultRetention`. */
  defaultRetention?: Duration;
  /** `runtime.maxInputBytes`. */
  maxInputBytes?: number;
  /** `router.startRate`: runs per minute per account per instance. */
  startRate?: number;
}

/** The settings after `resolveRuntimeSettings` parsed them. */
export interface RuntimeSettings {
  defaultRunTimeoutMs: number;
  defaultRetentionMs: number;
  maxInputBytes: number;
  startRate: number;
}

export const RUNTIME_SETTING_DEFAULTS = {
  defaultRunTimeout: '1h',
  defaultRetention: '30d',
  maxInputBytes: 1024 * 1024,
  startRate: 60,
} as const satisfies Required<RuntimeSettingsInput>;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveRuntimeSettings(input: RuntimeSettingsInput = {}): RuntimeSettings {
  return {
    defaultRunTimeoutMs: positiveDuration(
      'runtime.defaultRunTimeout',
      input.defaultRunTimeout ?? RUNTIME_SETTING_DEFAULTS.defaultRunTimeout,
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
