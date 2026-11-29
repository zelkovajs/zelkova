import { describe, expect, it } from 'vitest';

import { isDuration, parseDuration, positiveDuration } from '../../src/contracts/duration.js';
import { ZelkovaError } from '../../src/contracts/errors.js';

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

describe('positiveDuration', () => {
  it('returns the milliseconds of a duration longer than 0ms', () => {
    expect(positiveDuration('logs.flushInterval', '1ms')).toBe(1);
    expect(positiveDuration('logs.flushInterval', '30s')).toBe(30_000);
  });

  it('refuses a duration of 0ms and names the setting', () => {
    try {
      positiveDuration('logs.flushInterval', '0s');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ZelkovaError);
      expect((error as ZelkovaError).code).toBe('invalid_input');
      expect((error as ZelkovaError).message).toBe('The setting logs.flushInterval must be longer than 0ms.');
      expect((error as ZelkovaError).details).toEqual({ setting: 'logs.flushInterval' });
    }
  });

  it('refuses a value that is not a duration and names the setting', () => {
    try {
      positiveDuration('llm.callTimeout', 'soon');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ZelkovaError);
      expect((error as ZelkovaError).code).toBe('invalid_input');
      expect((error as ZelkovaError).message).toBe(
        'The setting llm.callTimeout is not valid: Invalid duration "soon". Use a whole number and a unit: ms, s, m, h or d.',
      );
      expect((error as ZelkovaError).details).toEqual({ setting: 'llm.callTimeout' });
    }
  });
});
