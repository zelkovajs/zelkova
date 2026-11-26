import { describe, expect, it } from 'vitest';

import { isDuration, parseDuration } from '../src/duration.js';
import { ZelkovaError } from '../src/errors.js';

describe('parseDuration', () => {
  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['10m', 600_000],
    ['2h', 7_200_000],
    ['3d', 259_200_000],
    ['0s', 0],
  ])('turns %s into %d milliseconds', (value, ms) => {
    expect(parseDuration(value)).toBe(ms);
    expect(isDuration(value)).toBe(true);
  });

  it.each([
    '',
    '30',
    's',
    '1.5s',
    '-1s',
    '+1s',
    ' 30s',
    '30s ',
    '30 s',
    '30S',
    '1w',
    '1y',
    '1sec',
    '10mm',
    '1h30m',
    '99999999999999999d',
  ])('rejects %j', (value) => {
    expect(() => parseDuration(value)).toThrow(ZelkovaError);
    expect(isDuration(value)).toBe(false);
  });

  it('throws invalid_input', () => {
    try {
      parseDuration('ten seconds');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ZelkovaError);
      expect((error as ZelkovaError).code).toBe('invalid_input');
    }
  });
});
