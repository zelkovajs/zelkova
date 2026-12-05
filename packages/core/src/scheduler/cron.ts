import { Cron } from 'croner';

import { ZelkovaError } from '../contracts/index.js';

// The rule of SPECS.md, section "Scheduled tasks", part "Time". croner gives the rule
// only for a fixed-time job, so the scheduler runs croner in UTC on the local clock
// times of the zone. UTC has no clock change, so croner applies no rule of its own.
// Then `instantOf` maps each local time to an instant. Decision 0004, check 1, and
// `trials/0004-schedules-and-slack/checks.mjs` hold the source of this code.

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const formats = new Map<string, Intl.DateTimeFormat>();

function formatOf(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formats.set(zone, format);
  }
  return format;
}

/** The local clock time of `ms` in `zone`, as a UTC timestamp, to the minute. */
export function wallOf(ms: number, zone: string): number {
  const parts: Record<string, number> = {};
  for (const { type, value } of formatOf(zone).formatToParts(ms)) parts[type] = Number(value);
  return Date.UTC(parts['year']!, parts['month']! - 1, parts['day']!, parts['hour']!, parts['minute']!);
}

/** The first instant whose local time is `wall`, or the end of the gap that holds `wall`. */
export function instantOf(wall: number, zone: string): number {
  const before = wallOf(wall - DAY_MS, zone) - (wall - DAY_MS);
  const after = wallOf(wall + DAY_MS, zone) - (wall + DAY_MS);
  const hits = [wall - before, wall - after].filter((ms) => wallOf(ms, zone) === wall);
  if (hits.length > 0) return Math.min(...hits);
  // A gap: the local time jumps from before `wall` to after it between these instants.
  let low = wall - after;
  let high = wall - before;
  while (high - low > MINUTE_MS) {
    const middle = low + Math.floor((high - low) / (2 * MINUTE_MS)) * MINUTE_MS;
    if (wallOf(middle, zone) < wall) low = middle;
    else high = middle;
  }
  return high;
}

function cronOf(expr: string): Cron {
  return new Cron(expr, { timezone: 'UTC', mode: '5-part', paused: true });
}

/**
 * The next due time of `expr` in `zone` after the instant `after`, as SPECS.md states.
 * A local time in a gap fires at the end of the gap. A local time that occurs twice
 * fires once, at its first instant.
 * @returns `null` if the expression never fires again.
 */
export function nextDue(expr: string, zone: string, after: number): number | null {
  const cron = cronOf(expr);
  let wall = wallOf(after, zone);
  for (;;) {
    const next = cron.nextRun(new Date(wall));
    if (next === null) return null;
    wall = next.getTime();
    const due = instantOf(wall, zone);
    if (due > after) return due;
  }
}

/**
 * Checks a cron expression of five fields and an IANA time zone.
 * @throws {ZelkovaError} `invalid_input` with the field `when`, if one does not parse or
 *   the expression never fires after `now`.
 */
export function checkCron(expr: string, zone: string, now: number): void {
  try {
    formatOf(zone);
  } catch {
    throw new ZelkovaError('invalid_input', `The time zone "${zone}" is not a known IANA time zone.`, { field: 'when.timezone' });
  }
  try {
    cronOf(expr);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The cron expression "${expr}" is not valid: ${(error as Error).message}`, { field: 'when.cron' });
  }
  if (nextDue(expr, zone, now) === null) {
    throw new ZelkovaError('invalid_input', `The cron expression "${expr}" never fires.`, { field: 'when.cron' });
  }
}
