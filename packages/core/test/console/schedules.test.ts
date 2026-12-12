import { describe, expect, it } from 'vitest';

import type { Schedule } from '../../console/src/app/api.js';
import { formatTimeIn } from '../../console/src/app/format.js';
import { changesOf, draftOf, inputOf, localTimeValue } from '../../console/src/app/schedules.js';

const schedule: Schedule = {
  id: 'sch_1' as Schedule['id'],
  name: 'nightly',
  workflow: 'report',
  input: { b: 1, a: [1, 2] },
  when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' },
  runAs: 'acc_1' as Schedule['runAs'],
  missed: 'skip',
  overlap: 'skip',
  enabled: true,
  nextDueAt: null,
  pausedReason: null,
  lastRunId: null,
  managedBy: null,
};

describe('the schedule form', () => {
  it('sends only the changed fields in a PATCH, and compares the input without the key order', () => {
    const same = inputOf(draftOf(schedule), { a: [1, 2], b: 1 });
    expect(changesOf(schedule, same)).toEqual({});
    expect(changesOf(schedule, { ...same, overlap: 'queue', input: { a: [2] } })).toEqual({ overlap: 'queue', input: { a: [2] } });
    expect(changesOf(schedule, { ...same, when: { cron: '0 2 * * *', timezone: 'UTC' } })).toEqual({
      when: { cron: '0 2 * * *', timezone: 'UTC' },
    });
  });

  it('sends the input in each change of a schedule whose input is lost (#683)', () => {
    const lost: Schedule = { ...schedule, input: null, lost: ['input'] };
    expect(changesOf(lost, inputOf(draftOf(lost), { a: 1 }))).toEqual({ input: { a: 1 } });
    expect(changesOf(lost, { ...inputOf(draftOf(lost), null), enabled: false })).toEqual({ input: null, enabled: false });
  });

  it('turns a one-off time of the browser into an ISO time and back', () => {
    const at = '2026-12-24T09:30:00.000Z';
    const once: Schedule = { ...schedule, when: { at } };
    const draft = draftOf(once);
    expect(draft.repeat).toBe(false);
    expect(draft.at).toBe(localTimeValue(at));
    expect(inputOf(draft, {}).when).toEqual({ at });
    expect(changesOf(once, inputOf(draft, once.input))).toEqual({});
    // The form shows minutes, so an unchanged time with seconds is not a change.
    const withSeconds: Schedule = { ...schedule, when: { at: '2026-12-24T09:30:30.000Z' } };
    expect(changesOf(withSeconds, inputOf(draftOf(withSeconds), withSeconds.input))).toEqual({});
    // A time that does not parse goes to the server as it is.
    expect(inputOf({ ...draft, at: '' }, {}).when).toEqual({ at: '' });
  });

  it('gives a new schedule the defaults of SPECS', () => {
    expect(inputOf({ ...draftOf(), timezone: ' ' }, {})).toMatchObject({ when: { cron: '', timezone: 'UTC' }, missed: 'skip', overlap: 'skip', enabled: true });
  });

  it('shows a time in a time zone', () => {
    expect(formatTimeIn('2026-12-05T17:00:00.000Z', 'Asia/Seoul')).toContain('2:00');
    expect(formatTimeIn('not a time', 'UTC')).toBe('not a time');
    expect(formatTimeIn('2026-12-05T17:00:00.000Z', 'No/Zone')).not.toBe('');
  });
});
