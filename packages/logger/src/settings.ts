import { ZelkovaError, parseDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts';

/** The `logs` section of `zelkova.config.ts`. */
export interface LogSettingsInput {
  flushInterval?: Duration;
  batchSize?: number;
  bufferMax?: number;
  shutdownFlush?: Duration;
  /** How long an entry without a run, other than `admin`, stays. */
  retention?: Duration;
  maxDataBytes?: number;
  stdout?: boolean;
}

/** The `logs` settings after `resolveLogSettings` parsed them. */
export interface LogSettings {
  flushIntervalMs: number;
  batchSize: number;
  bufferMax: number;
  shutdownFlushMs: number;
  retentionMs: number;
  maxDataBytes: number;
  stdout: boolean;
}

export const LOG_SETTING_DEFAULTS = {
  flushInterval: '1s',
  batchSize: 200,
  bufferMax: 10_000,
  shutdownFlush: '5s',
  retention: '90d',
  maxDataBytes: 64 * 1024,
  stdout: true,
} as const satisfies Required<LogSettingsInput>;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveLogSettings(input: LogSettingsInput = {}): LogSettings {
  const stdout = input.stdout ?? LOG_SETTING_DEFAULTS.stdout;
  if (typeof stdout !== 'boolean') {
    throw new ZelkovaError('invalid_input', 'The setting logs.stdout must be true or false.', { setting: 'logs.stdout' });
  }
  return {
    flushIntervalMs: positiveDuration('logs.flushInterval', input.flushInterval ?? LOG_SETTING_DEFAULTS.flushInterval),
    batchSize: positiveInteger('logs.batchSize', input.batchSize ?? LOG_SETTING_DEFAULTS.batchSize),
    bufferMax: positiveInteger('logs.bufferMax', input.bufferMax ?? LOG_SETTING_DEFAULTS.bufferMax),
    shutdownFlushMs: duration('logs.shutdownFlush', input.shutdownFlush ?? LOG_SETTING_DEFAULTS.shutdownFlush),
    retentionMs: positiveDuration('logs.retention', input.retention ?? LOG_SETTING_DEFAULTS.retention),
    maxDataBytes: positiveInteger('logs.maxDataBytes', input.maxDataBytes ?? LOG_SETTING_DEFAULTS.maxDataBytes),
    stdout,
  };
}

function positiveInteger(setting: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be a whole number of 1 or more.`, { setting });
  }
  return value;
}

function duration(setting: string, value: string): number {
  try {
    return parseDuration(value);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} is not valid: ${(error as Error).message}`, { setting });
  }
}

function positiveDuration(setting: string, value: string): number {
  const ms = duration(setting, value);
  if (ms < 1) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be longer than 0ms.`, { setting });
  }
  return ms;
}
