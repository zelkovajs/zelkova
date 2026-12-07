import { describe, expect, it } from 'vitest';

import { formatDuration, formatUsd, formatValue } from '../../console/src/app/format.js';
import { en, t } from '../../console/src/app/messages.js';

describe('formatValue', () => {
  it('keeps a string as it is, HTML included, and formats other values as JSON', () => {
    expect(formatValue('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');
    expect(formatValue({ a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}');
    expect(formatValue(null)).toBe('null');
    expect(formatValue(undefined)).toBe('');
  });
});

describe('formatUsd', () => {
  it('keeps two decimals at least and six at most, the scale of a cost in the store', () => {
    expect(formatUsd(12.5)).toBe('$12.50');
    expect(formatUsd(0.000123)).toBe('$0.000123');
    expect(formatUsd(1234567.5)).toBe('$1,234,567.50');
  });
});

describe('formatDuration', () => {
  it('gives the time between two timestamps', () => {
    expect(formatDuration('2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.250Z')).toBe('250 ms');
    expect(formatDuration('2026-11-26T00:00:00.000Z', '2026-11-26T00:00:01.500Z')).toBe('1.5 s');
    expect(formatDuration('2026-11-26T00:00:00.000Z', '2026-11-26T00:03:04.000Z')).toBe('3 min 4 s');
    expect(formatDuration('2026-11-26T00:00:00.000Z', '2026-11-26T00:00:59.960Z')).toBe('59.9 s');
    expect(formatDuration('2026-11-26T00:00:00.000Z', '2026-11-26T00:01:59.500Z')).toBe('1 min 59 s');
    expect(formatDuration('2026-11-26T00:00:00.000Z', null)).toBeNull();
  });
});

describe('the message catalog', () => {
  it('replaces each named value, and keeps an unknown name', () => {
    expect(t('run.title', { id: 'run_1' })).toBe('Run run_1');
    expect(t('run.title')).toBe('Run {id}');
  });

  it('has a status label for each run status', () => {
    for (const status of ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled']) {
      expect(Object.hasOwn(en, `status.${status}`)).toBe(true);
    }
  });
});
