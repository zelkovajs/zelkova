import { describe, expect, it } from 'vitest';

import type { Clock } from '../../src/contracts/clock.js';
import { createIdGenerator, hasIdPrefix, ID_PREFIXES } from '../../src/contracts/ids.js';
import { systemClock } from '../../src/contracts/clock.js';

function fixedClock(ms: number): Clock {
  return { ...systemClock, now: () => new Date(ms) };
}

describe('createIdGenerator', () => {
  const newId = createIdGenerator(systemClock);

  it.each(ID_PREFIXES)('makes an ID with the prefix %s and a ULID', (prefix) => {
    const id = newId(prefix);
    expect(id).toMatch(new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`));
    expect(hasIdPrefix(id, prefix)).toBe(true);
  });

  it('takes the ULID time from the clock', () => {
    const a = createIdGenerator(fixedClock(1_000_000))('run');
    const b = createIdGenerator(fixedClock(2_000_000))('run');
    expect(a.slice(4, 14)).not.toBe(b.slice(4, 14));
    expect(a < b).toBe(true);
  });

  it('keeps the order of creation in the same millisecond', () => {
    const gen = createIdGenerator(fixedClock(1_700_000_000_000));
    const ids = Array.from({ length: 50 }, () => gen('log'));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('hasIdPrefix', () => {
  const newId = createIdGenerator(systemClock);

  it('rejects an ID with a different prefix', () => {
    expect(hasIdPrefix(newId('acc'), 'run')).toBe(false);
    expect(hasIdPrefix(newId('wait'), 'run')).toBe(false);
  });

  it('rejects a value without a valid ULID', () => {
    expect(hasIdPrefix('run_', 'run')).toBe(false);
    expect(hasIdPrefix('run_123', 'run')).toBe(false);
    expect(hasIdPrefix('run_01jd3q0000000000000000000a', 'run')).toBe(false);
    expect(hasIdPrefix('run01JD3Q00000000000000000000', 'run')).toBe(false);
  });
});
