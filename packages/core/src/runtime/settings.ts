import { ZelkovaError, positiveDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/**
 * The settings of SPECS.md, section "Router and runs", part "6. Configuration", that
 * this milestone reads.
 */
export interface RuntimeSettingsInput {
  /** `runtime.maxRunning`: the most runs that execute on this instance at once. */
  maxRunning?: number;
  /** `runtime.heartbeat`: the time between two writes of `instances.last_seen_at`. */
  heartbeat?: Duration;
  /** `runtime.instanceTimeout`: an instance without a heartbeat for this time is lost. At least three heartbeats. */
  instanceTimeout?: Duration;
  /** `runtime.sweepInterval`: the time between two passes of the sweeper. */
  sweepInterval?: Duration;
  /** `runtime.shutdownGrace`: the time that the runs get at shutdown before the engine stops. */
  shutdownGrace?: Duration;
  /** `runtime.defaultRunTimeout`. */
  defaultRunTimeout?: Duration;
  /** `runtime.defaultStepTimeout`. */
  defaultStepTimeout?: Duration;
  /** `runtime.defaultWaitTimeout`: the timeout of a wait that gives no `timeout`. */
  defaultWaitTimeout?: Duration;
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
  heartbeatMs: number;
  instanceTimeoutMs: number;
  sweepIntervalMs: number;
  shutdownGraceMs: number;
  defaultRunTimeoutMs: number;
  defaultStepTimeoutMs: number;
  defaultWaitTimeoutMs: number;
  defaultRetry: { attempts: number; initialMs: number; maxMs: number };
  maxStepResultBytes: number;
  defaultRetentionMs: number;
  maxInputBytes: number;
  startRate: number;
}

export const RUNTIME_SETTING_DEFAULTS = {
  maxRunning: 10,
  heartbeat: '10s',
  instanceTimeout: '60s',
  sweepInterval: '10s',
  shutdownGrace: '30s',
  defaultRunTimeout: '1h',
  defaultStepTimeout: '5m',
  defaultWaitTimeout: '7d',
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
  const heartbeatMs = positiveDuration('runtime.heartbeat', input.heartbeat ?? RUNTIME_SETTING_DEFAULTS.heartbeat);
  const instanceTimeoutMs = positiveDuration('runtime.instanceTimeout', input.instanceTimeout ?? RUNTIME_SETTING_DEFAULTS.instanceTimeout);
  // A shorter timeout judges a live instance lost after one slow heartbeat.
  if (instanceTimeoutMs < 3 * heartbeatMs) {
    throw new ZelkovaError('invalid_input', 'The setting runtime.instanceTimeout must be at least three times runtime.heartbeat.', {
      setting: 'runtime.instanceTimeout',
    });
  }
  return {
    maxRunning: positiveInteger('runtime.maxRunning', input.maxRunning ?? RUNTIME_SETTING_DEFAULTS.maxRunning),
    heartbeatMs,
    instanceTimeoutMs,
    sweepIntervalMs: positiveDuration('runtime.sweepInterval', input.sweepInterval ?? RUNTIME_SETTING_DEFAULTS.sweepInterval),
    shutdownGraceMs: positiveDuration('runtime.shutdownGrace', input.shutdownGrace ?? RUNTIME_SETTING_DEFAULTS.shutdownGrace),
    defaultRunTimeoutMs: positiveDuration(
      'runtime.defaultRunTimeout',
      input.defaultRunTimeout ?? RUNTIME_SETTING_DEFAULTS.defaultRunTimeout,
    ),
    defaultStepTimeoutMs: positiveDuration(
      'runtime.defaultStepTimeout',
      input.defaultStepTimeout ?? RUNTIME_SETTING_DEFAULTS.defaultStepTimeout,
    ),
    defaultWaitTimeoutMs: positiveDuration(
      'runtime.defaultWaitTimeout',
      input.defaultWaitTimeout ?? RUNTIME_SETTING_DEFAULTS.defaultWaitTimeout,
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
