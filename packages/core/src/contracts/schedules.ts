import type { AccountId, RunId, ScheduleId, Timestamp } from './ids.js';

// The types of SPECS.md, section "Scheduled tasks", part "2. Public interface". The
// console reads them, so the core contracts hold them. `FiringPage` and `ScheduleList`
// are the bodies of `/v1/admin/schedules`.

export interface ScheduleInput {
  /** Unique, for example `nightly-sales-kr`. */
  name: string;
  workflow: string;
  input: unknown;
  /** A cron expression of five fields in an IANA zone (default `UTC`), or one firing at `at`. */
  when: { cron: string; timezone?: string } | { at: Timestamp };
  /** Usually a service account. */
  runAs: AccountId;
  /** The default is `skip`. */
  missed?: 'skip' | 'catch-up';
  /** The default is `skip`. */
  overlap?: 'skip' | 'queue' | 'parallel';
  /** The default is `true`. */
  enabled?: boolean;
}

export interface Schedule extends Required<Omit<ScheduleInput, 'when'>> {
  id: ScheduleId;
  when: ScheduleInput['when'];
  nextDueAt: Timestamp | null;
  pausedReason: 'account-suspended' | null;
  lastRunId: RunId | null;
  /** Milestone 7: a record that a module keeps. A person changes it only through that module. */
  managedBy: 'browser' | null;
  /** #683: the input is lost, and `input` is null. The field is absent when nothing is lost. */
  lost?: 'input'[];
}

export interface Firing {
  dueAt: Timestamp;
  outcome: 'started' | 'skipped-missed' | 'skipped-overlap' | 'failed';
  runId: RunId | null;
  errorCode: string | null;
}

export interface ScheduleList {
  items: Schedule[];
}

/** One page of firings, newest first. `next` is absent on the last page. */
export interface FiringPage {
  items: Firing[];
  next?: string;
}
