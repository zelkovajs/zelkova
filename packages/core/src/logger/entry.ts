import { LOG_KINDS, ZelkovaError, hasIdPrefix, isErrorCode, isWorkflowName } from '../contracts/index.js';
import type { IdGenerator, LogEntry, LogId } from '../contracts/index.js';

import type { LogScope } from './scope.js';

/**
 * `id` and `at` come from the logger. `requestId`, `runId` and `accountId` default to the current scope.
 * `workflow` defaults to the workflow of the scope when the entry has the run of the scope.
 */
export type NewLogEntry = Omit<LogEntry, 'id' | 'at'>;

// The core contracts own the list, because the console reads it.
export { LOG_KINDS };

/** The most keys that `meta` can hold. */
export const META_MAX_KEYS = 20;
/** The most characters that a string value in `meta` can hold. */
export const META_MAX_STRING = 256;

const INTEGER_MAX = 2_147_483_647; // `duration_ms` is a PostgreSQL integer.
const YEAR_OF_ADMIN_ENTRIES = 1;

/** An entry with its ID, its time and the IDs of the scope. `data` is cut to the limit. */
export interface PreparedEntry {
  entry: LogEntry;
  purgeAfter: Date | null;
}

export interface PrepareContext {
  ids: IdGenerator;
  now: Date;
  scope: LogScope | undefined;
  maxDataBytes: number;
  retentionMs: number;
}

/**
 * Checks the shape of a new entry, gives it an ID and a time, fills the scope IDs
 * that it leaves out, and cuts `data` at `maxDataBytes`.
 *
 * An error message names the field, never its value: a value can hold organization data.
 * @throws {ZelkovaError} with the code `internal` if the entry is malformed. A malformed entry is a bug.
 */
export function prepareEntry(input: NewLogEntry, context: PrepareContext): PreparedEntry {
  if (typeof input !== 'object' || input === null) malformed('The entry is not an object.');
  if (!(LOG_KINDS as readonly string[]).includes(input.kind)) malformed('The field kind is not a known log kind.');
  if (input.outcome !== 'ok' && input.outcome !== 'error') malformed('The field outcome must be ok or error.');

  const entry: LogEntry = {
    id: context.ids('log') as LogId,
    at: context.now.toISOString(),
    kind: input.kind,
    outcome: input.outcome,
  };

  const requestId = input.requestId ?? context.scope?.requestId;
  if (requestId !== undefined) {
    if (typeof requestId !== 'string' || !hasIdPrefix(requestId, 'req')) malformed('The field requestId is not a request ID.');
    entry.requestId = requestId;
  }
  const runId = input.runId ?? context.scope?.runId;
  if (runId !== undefined) {
    if (typeof runId !== 'string' || !hasIdPrefix(runId, 'run')) malformed('The field runId is not a run ID.');
    entry.runId = runId;
  }
  // An entry of a different run does not get the workflow of the scope.
  const workflow = input.workflow ?? (runId !== undefined && runId === context.scope?.runId ? context.scope.workflow : undefined);
  if (workflow !== undefined) {
    if (typeof workflow !== 'string' || !isWorkflowName(workflow)) malformed('The field workflow is not a workflow name.');
    entry.workflow = workflow;
  }
  const accountId = input.accountId ?? context.scope?.accountId;
  if (accountId !== undefined) {
    if (typeof accountId !== 'string' || !hasIdPrefix(accountId, 'acc')) malformed('The field accountId is not an account ID.');
    entry.accountId = accountId;
  }
  if (input.name !== undefined) {
    if (typeof input.name !== 'string') malformed('The field name is not a string.');
    entry.name = input.name;
  }
  if (input.errorCode !== undefined) {
    if (typeof input.errorCode !== 'string' || !isErrorCode(input.errorCode)) malformed('The field errorCode is not a known error code.');
    entry.errorCode = input.errorCode;
  }
  if (input.durationMs !== undefined) {
    const ms = input.durationMs;
    if (!Number.isInteger(ms) || ms < 0 || ms > INTEGER_MAX) malformed('The field durationMs is not a whole number of 0 or more.');
    entry.durationMs = ms;
  }
  if (input.usage !== undefined) {
    entry.usage = checkUsage(input.usage);
  }
  if (input.meta !== undefined) {
    entry.meta = checkMeta(input.meta);
  }
  if (input.data !== undefined) {
    const { value, truncated } = cutData(input.data, context.maxDataBytes);
    if (value !== undefined) entry.data = value;
    if (truncated) entry.meta = { ...entry.meta, truncated: true };
  }

  return { entry, purgeAfter: purgeAfter(entry, context) };
}

/**
 * When the retention job deletes the entry. A run entry goes with its run, so it has
 * no time. An `admin` entry stays one year, and each other entry stays `logs.retention`.
 */
function purgeAfter(entry: LogEntry, context: PrepareContext): Date | null {
  if (entry.runId !== undefined) return null;
  if (entry.kind === 'admin') {
    const at = new Date(context.now);
    at.setUTCFullYear(at.getUTCFullYear() + YEAR_OF_ADMIN_ENTRIES);
    return at;
  }
  return new Date(context.now.getTime() + context.retentionMs);
}

function checkUsage(usage: unknown): NonNullable<LogEntry['usage']> {
  if (typeof usage !== 'object' || usage === null) malformed('The field usage is not an object.');
  const { inputTokens, outputTokens, costUsd } = usage as Record<string, unknown>;
  for (const [field, value] of [['inputTokens', inputTokens], ['outputTokens', outputTokens], ['costUsd', costUsd]] as const) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      malformed(`The field usage.${field} is not a number of 0 or more.`);
    }
  }
  return { inputTokens: inputTokens as number, outputTokens: outputTokens as number, costUsd: costUsd as number };
}

function checkMeta(meta: unknown): NonNullable<LogEntry['meta']> {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) malformed('The field meta is not an object.');
  const keys = Object.keys(meta);
  // The logger adds `truncated` itself. That key does not count toward the limit.
  if (keys.filter((key) => key !== 'truncated').length > META_MAX_KEYS) {
    malformed(`The field meta has more than ${META_MAX_KEYS} keys.`);
  }
  const result: [string, string | number | boolean][] = [];
  for (const key of keys) {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value === 'string') {
      if (value.length > META_MAX_STRING) malformed(`The value of meta.${key} has more than ${META_MAX_STRING} characters.`);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) malformed(`The value of meta.${key} is not a finite number.`);
    } else if (typeof value !== 'boolean') {
      malformed(`The value of meta.${key} is not a string, a number or a boolean.`);
    }
    result.push([key, value as string | number | boolean]);
  }
  // `Object.fromEntries` makes own keys. A key such as `__proto__` stays a plain key.
  return Object.fromEntries(result);
}

/**
 * Returns the data as it is if its JSON has `maxBytes` bytes or fewer. Otherwise
 * returns the longest start of that JSON, as a string, whose own JSON has `maxBytes`
 * bytes or fewer. The store then holds `maxBytes` bytes or fewer of JSON. If even an
 * empty string does not fit, returns `undefined`: the entry then has no data.
 */
export function cutData(data: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  let json: string | undefined;
  try {
    json = JSON.stringify(data);
  } catch {
    malformed('The field data cannot become JSON.');
  }
  if (json === undefined) malformed('The field data cannot become JSON.');
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return { value: data, truncated: false };

  const fits = (length: number): boolean => Buffer.byteLength(JSON.stringify(json.slice(0, length)), 'utf8') <= maxBytes;
  // An empty string takes 2 bytes of JSON. Below that limit, no data fits.
  if (!fits(0)) return { value: undefined, truncated: true };
  let low = 0;
  let high = json.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  // Do not keep half of a surrogate pair.
  const code = json.charCodeAt(low - 1);
  if (low > 0 && code >= 0xd800 && code <= 0xdbff) low -= 1;
  return { value: json.slice(0, low), truncated: true };
}

function malformed(message: string): never {
  throw new ZelkovaError('internal', `Malformed log entry. ${message}`);
}
