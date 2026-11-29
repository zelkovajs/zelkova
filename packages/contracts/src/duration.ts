import { ZelkovaError } from './errors.js';
import type { Duration } from './ids.js';

const UNIT_MS = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

/** The form of a duration: a whole number and a unit. */
export const DURATION_PATTERN = /^(\d+)(ms|s|m|h|d)$/;

/**
 * Turns a duration such as `500ms`, `30s`, `10m`, `2h` or `3d` into milliseconds.
 * The number is a whole number with no sign. Startup calls this function once
 * for each duration in the configuration.
 * @throws {ZelkovaError} with the code `invalid_input` if the value is not a valid duration. Startup then stops.
 */
export function parseDuration(value: string): number {
  const match = DURATION_PATTERN.exec(value);
  if (match === null) {
    throw new ZelkovaError('invalid_input', `Invalid duration "${value}". Use a whole number and a unit: ms, s, m, h or d.`);
  }
  const amount = Number(match[1]);
  const ms = amount * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  if (!Number.isSafeInteger(ms)) {
    throw new ZelkovaError('invalid_input', `Invalid duration "${value}". The value is too large.`);
  }
  return ms;
}

/** Returns true if `parseDuration` accepts the value. */
export function isDuration(value: string): value is Duration {
  const match = DURATION_PATTERN.exec(value);
  if (match === null) return false;
  return Number.isSafeInteger(Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]);
}

/**
 * Parses the duration of a setting, and refuses a duration of 0ms.
 * `setting` names the setting in the error, for example `logs.flushInterval`.
 * @throws {ZelkovaError} with the code `invalid_input` and the detail `setting` if the value is not valid. Startup then stops.
 */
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
