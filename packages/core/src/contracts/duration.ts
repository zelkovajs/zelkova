import { parseDuration } from '@zelkovajs/adapter-kit/contracts';

import { ZelkovaError } from './errors.js';

// `@zelkovajs/adapter-kit` owns the duration parser, so an adapter parses a duration as the core does.
export { DURATION_PATTERN, isDuration, parseDuration } from '@zelkovajs/adapter-kit/contracts';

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
