import { ZelkovaError, positiveDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/** The settings of SPECS.md, section "Scheduled tasks", part "6. Configuration". */
export interface SchedulerSettingsInput {
  /** `scheduler.tick`: the time between two ticks of one instance. */
  tick?: Duration;
  /** `scheduler.missedGrace`: a due time older than this at a tick is missed. */
  missedGrace?: Duration;
  /** `scheduler.maxCatchUp`: the most missed due times that a `catch-up` schedule fires at one tick. */
  maxCatchUp?: number;
  /** `scheduler.historyRetention`: how long a firing stays. */
  historyRetention?: Duration;
}

/** The settings after `resolveSchedulerSettings` parsed them. */
export interface SchedulerSettings {
  tickMs: number;
  missedGraceMs: number;
  maxCatchUp: number;
  historyRetentionMs: number;
}

export const SCHEDULER_SETTING_DEFAULTS = {
  tick: '15s',
  missedGrace: '5m',
  maxCatchUp: 10,
  historyRetention: '90d',
} as const satisfies Required<SchedulerSettingsInput>;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveSchedulerSettings(input: SchedulerSettingsInput = {}): SchedulerSettings {
  const maxCatchUp = input.maxCatchUp ?? SCHEDULER_SETTING_DEFAULTS.maxCatchUp;
  if (!Number.isSafeInteger(maxCatchUp) || maxCatchUp < 0) {
    throw new ZelkovaError('invalid_input', 'The setting scheduler.maxCatchUp must be a whole number of 0 or more.', {
      setting: 'scheduler.maxCatchUp',
    });
  }
  return {
    tickMs: positiveDuration('scheduler.tick', input.tick ?? SCHEDULER_SETTING_DEFAULTS.tick),
    missedGraceMs: positiveDuration('scheduler.missedGrace', input.missedGrace ?? SCHEDULER_SETTING_DEFAULTS.missedGrace),
    maxCatchUp,
    historyRetentionMs: positiveDuration('scheduler.historyRetention', input.historyRetention ?? SCHEDULER_SETTING_DEFAULTS.historyRetention),
  };
}
