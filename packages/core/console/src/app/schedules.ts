import type { Schedule, ScheduleInput } from './api.js';

// The values of the schedule form on the Schedules page, and the body that a save sends.
// These functions use no React, so the unit tests call them directly.

/** The values of the schedule form. `at` is the value of a `datetime-local` input, in the time zone of the browser. */
export interface ScheduleDraft {
  name: string;
  workflow: string;
  repeat: boolean;
  cron: string;
  timezone: string;
  at: string;
  runAs: string;
  missed: NonNullable<ScheduleInput['missed']>;
  overlap: NonNullable<ScheduleInput['overlap']>;
  enabled: boolean;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** The value of a `datetime-local` input for an ISO time, in the time zone of the browser. */
export function localTimeValue(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The form values of a schedule, or the defaults of SPECS.md for a new schedule. */
export function draftOf(schedule?: Schedule): ScheduleDraft {
  if (schedule === undefined) {
    return { name: '', workflow: '', repeat: true, cron: '', timezone: 'UTC', at: '', runAs: '', missed: 'skip', overlap: 'skip', enabled: true };
  }
  const when = schedule.when;
  return {
    name: schedule.name,
    workflow: schedule.workflow,
    repeat: 'cron' in when,
    cron: 'cron' in when ? when.cron : '',
    timezone: 'cron' in when ? (when.timezone ?? 'UTC') : 'UTC',
    at: 'at' in when ? localTimeValue(when.at) : '',
    runAs: schedule.runAs,
    missed: schedule.missed,
    overlap: schedule.overlap,
    enabled: schedule.enabled,
  };
}

/**
 * The body of a create from the form values and the workflow input. A one-off time
 * that does not parse goes to the server as it is, and the server answers `invalid_input`.
 */
export function inputOf(draft: ScheduleDraft, input: unknown): ScheduleInput {
  const at = new Date(draft.at);
  return {
    name: draft.name.trim(),
    workflow: draft.workflow.trim(),
    input,
    when: draft.repeat
      ? { cron: draft.cron.trim(), timezone: draft.timezone.trim() || 'UTC' }
      : { at: Number.isNaN(at.getTime()) ? draft.at : at.toISOString() },
    runAs: draft.runAs as ScheduleInput['runAs'],
    missed: draft.missed,
    overlap: draft.overlap,
    enabled: draft.enabled,
  };
}

/** JSON with the keys of each object in order, so that two equal values give the same text. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The fields of the body that differ from the schedule: the body of a `PATCH`. A
 * `PATCH` that names `workflow`, `input` or `runAs` fails while a firing has no run, and
 * a change of `when` computes the next due time again. So the body holds only the changes.
 */
export function changesOf(schedule: Schedule, next: ScheduleInput): Partial<ScheduleInput> {
  const changes: Partial<ScheduleInput> = {};
  const set = <K extends keyof ScheduleInput>(key: K): void => {
    changes[key] = next[key];
  };
  if (next.name !== schedule.name) set('name');
  if (next.workflow !== schedule.workflow) set('workflow');
  // A lost input (#683) needs a new one in each change.
  if (schedule.lost !== undefined || stableJson(next.input) !== stableJson(schedule.input)) set('input');
  const before = schedule.when;
  const after = next.when;
  const sameWhen =
    'cron' in before && 'cron' in after
      ? before.cron === after.cron && (before.timezone ?? 'UTC') === (after.timezone ?? 'UTC')
      : // The form shows a time to the minute, so a time with seconds compares to the minute.
        'at' in before && 'at' in after && Math.floor(new Date(before.at).getTime() / 60_000) === Math.floor(new Date(after.at).getTime() / 60_000);
  if (!sameWhen) set('when');
  if (next.runAs !== schedule.runAs) set('runAs');
  if (next.missed !== schedule.missed) set('missed');
  if (next.overlap !== schedule.overlap) set('overlap');
  if (next.enabled !== schedule.enabled) set('enabled');
  return changes;
}
