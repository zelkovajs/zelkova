import { monotonicFactory } from 'ulid';

import type { Clock } from './clock.js';

export type Id<P extends string> = `${P}_${string}`;

export type RunId = Id<'run'>;
export type StepKey = { runId: RunId; name: string };
export type WaitId = Id<'wait'>;
export type AccountId = Id<'acc'>;
export type GrantId = Id<'grant'>;
export type AdapterRegistrationId = Id<'uad'>;
export type ScheduleId = Id<'sch'>;
export type RequestId = Id<'req'>;
export type LogId = Id<'log'>;
export type InvitationId = Id<'inv'>;          // identity
export type LinkId = Id<'lnk'>;                // identity: a linked channel identity
export type ServiceCredentialId = Id<'svc'>;   // identity: a service account's client credential
export type ModelCallId = Id<'mcall'>;         // LLM provider: one recorded model call
export type ChatSessionId = Id<'chs'>;         // chat session manager: one conversation
export type BrowserLeaseId = Id<'blz'>;        // browser module: one context lease

export type Timestamp = string; // ISO 8601, UTC
export type { Duration } from '@zelkovajs/adapter-kit/contracts';

/** The prefix of each ID type above. */
export const ID_PREFIXES = [
  'run', 'wait', 'acc', 'grant', 'uad', 'sch', 'req', 'log', 'inv', 'lnk', 'svc', 'mcall', 'chs', 'blz',
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Makes a new ID: the prefix, an underscore and a ULID. */
export type IdGenerator = <P extends IdPrefix>(prefix: P) => Id<P>;

/**
 * Returns an ID generator that takes the ULID time from the clock.
 * Two IDs made in the same millisecond still sort in the order of creation.
 */
export function createIdGenerator(clock: Clock): IdGenerator {
  const next = monotonicFactory();
  return <P extends IdPrefix>(prefix: P): Id<P> => `${prefix}_${next(clock.now().getTime())}`;
}

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Returns true if the value is an ID with the given prefix and a ULID.
 * IDs are opaque, so this check is the only code that reads an ID.
 */
export function hasIdPrefix<P extends IdPrefix>(value: string, prefix: P): value is Id<P> {
  const head = `${prefix}_`;
  return value.startsWith(head) && ULID_PATTERN.test(value.slice(head.length));
}

/**
 * The actor of the changes that `zelkova migrate` makes, such as the creation of a
 * stored secret. No account exists at the first migrate, so the actor is this fixed ID.
 * No account row has it.
 */
export const MIGRATE_ACTOR = 'acc_00000000000000000000000000' as AccountId;
