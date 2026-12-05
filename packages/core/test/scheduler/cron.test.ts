import { describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import { checkCron, nextDue } from '../../src/scheduler/index.js';

// The cases of decision 0004, check 1 (`trials/0004-schedules-and-slack/checks.mjs`).
// The 2027 dates: Europe/Berlin goes to summer time on 28 March at 02:00 local time
// (01:00Z), and back to winter time on 31 October at 03:00 local time (01:00Z).

function dueTimes(expr: string, zone: string, from: string, count: number): string[] {
  const out: string[] = [];
  let after = Date.parse(from);
  while (out.length < count) {
    after = nextDue(expr, zone, after)!;
    out.push(new Date(after).toISOString());
  }
  return out;
}

describe('nextDue', () => {
  it.each([
    ['0 2 * * *', 'Asia/Seoul', '2027-01-01T00:00:00Z', ['2027-01-01T17:00:00.000Z', '2027-01-02T17:00:00.000Z']],
    // Acceptance test 7: 02:30 is in the gap, so it fires once at 03:00 CEST.
    ['30 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', ['2027-03-28T01:00:00.000Z', '2027-03-29T00:30:00.000Z']],
    ['30 2 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z', ['2027-10-31T00:30:00.000Z', '2027-11-01T01:30:00.000Z']],
    // 02:00 and 02:30 fire once, in the first pass. The next due time is 03:00 CET.
    ['*/30 * * * *', 'Europe/Berlin', '2027-10-30T23:45:00Z', ['2027-10-31T00:00:00.000Z', '2027-10-31T00:30:00.000Z', '2027-10-31T02:00:00.000Z']],
    // 02:15 is in the gap, so it fires at 03:00 CEST (01:00Z). Then 03:15.
    ['15 * * * *', 'Europe/Berlin', '2027-03-28T00:00:00Z', ['2027-03-28T00:15:00.000Z', '2027-03-28T01:00:00.000Z', '2027-03-28T01:15:00.000Z']],
    // 02:00 and 02:30 are both in the gap, and both map to 03:00. 03:00 fires once.
    ['*/30 * * * *', 'Europe/Berlin', '2027-03-28T00:15:00Z', ['2027-03-28T00:30:00.000Z', '2027-03-28T01:00:00.000Z', '2027-03-28T01:30:00.000Z']],
    // A start in the second pass of the repeated hour: 02:30 fired already in the first pass.
    ['30 2 * * *', 'Europe/Berlin', '2027-10-31T01:10:00Z', ['2027-11-01T01:30:00.000Z']],
  ])('gives the rule of SPECS for %s in %s from %s', (expr, zone, from, expected) => {
    expect(dueTimes(expr, zone, from, expected.length)).toEqual(expected);
  });

  it('returns null for an expression that never fires', () => {
    expect(nextDue('0 0 30 2 *', 'UTC', Date.parse('2027-01-01T00:00:00Z'))).toBeNull();
  });
});

describe('checkCron', () => {
  const now = Date.parse('2027-01-01T00:00:00Z');
  const codeOf = (fn: () => void): unknown => {
    try {
      fn();
    } catch (error) {
      return error instanceof ZelkovaError ? { code: error.code, field: error.details?.['field'] } : error;
    }
    return undefined;
  };

  it('accepts five fields in an IANA zone', () => {
    expect(codeOf(() => checkCron('0 2 * * *', 'Asia/Seoul', now))).toBeUndefined();
  });

  it('refuses an unknown zone, a pattern with seconds, a bad field and a date that never comes', () => {
    expect(codeOf(() => checkCron('0 2 * * *', 'Mars/Base', now))).toEqual({ code: 'invalid_input', field: 'when.timezone' });
    expect(codeOf(() => checkCron('0 0 2 * * *', 'UTC', now))).toEqual({ code: 'invalid_input', field: 'when.cron' });
    expect(codeOf(() => checkCron('61 * * * *', 'UTC', now))).toEqual({ code: 'invalid_input', field: 'when.cron' });
    expect(codeOf(() => checkCron('0 0 30 2 *', 'UTC', now))).toEqual({ code: 'invalid_input', field: 'when.cron' });
  });
});
