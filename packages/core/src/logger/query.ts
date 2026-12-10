import type { Kysely, Selectable } from 'kysely';

import { LOGS_PERMISSION, ZelkovaError, hasIdPrefix, isErrorCode, isWorkflowName } from '../contracts/index.js';
import type { AccountId, Caller, LogId, LogKind, LogPage, LogView, Permission, RequestId, RunId, Timestamp } from '../contracts/index.js';
import type { Crypto, Database, EncContext } from '../store/index.js';

import { LOG_KINDS } from './entry.js';
import type { LogsTable } from './migrations.js';

// The core contracts own the permission, because the console reads it.
export { LOGS_PERMISSION };
/** The permission that lets an administrator in a session read each run, and the logs of each run. */
export const RUNS_ALL_PERMISSION = 'zelkova:runs-all' as const;
/** The page size of `query` without a `limit`. */
export const LOG_QUERY_LIMIT_DEFAULT = 50;
/** The largest page size of `query`. */
export const LOG_QUERY_LIMIT_MAX = 200;

/** The filter of `Logger.query`. SPECS.md, section "Logger", part "2. Public interface". */
export interface LogFilter {
  runId?: RunId;
  /** The entries of the runs of one workflow. An entry from before milestone 5 has no workflow. */
  workflow?: string;
  accountId?: AccountId;
  kind?: readonly LogKind[];
  /** The entries at this time or later. */
  since?: Timestamp;
  /** The entries before this time. */
  until?: Timestamp;
  cursor?: string;
  /** Default 50, at most 200. */
  limit?: number;
}

/**
 * What the query needs from the other modules. The logger starts before access
 * management and the runtime, so the application gives it later with
 * `attachReader`. The spec does not name this interface, so it is an addition.
 */
export interface LogReader {
  access: {
    effectivePermissions(caller: Caller): Promise<ReadonlySet<Permission>>;
    require(caller: Caller, permissions: readonly Permission[], options?: { attempt?: string }): Promise<void>;
  };
  /**
   * The account that started each run. A run that does not exist has no item in the
   * map. The logger does not read the `runs` table itself.
   */
  runStarters(ids: readonly RunId[]): Promise<ReadonlyMap<string, AccountId>>;
}

export interface QueryContext {
  db: Kysely<Database>;
  crypto: Pick<Crypto, 'decrypt'>;
  reader: LogReader;
}

function dataContext(id: string): EncContext {
  return { table: 'logs', column: 'data_enc', rowId: id };
}

function invalid(field: string, message: string): never {
  throw new ZelkovaError('invalid_input', message, { field });
}

function timeOf(field: 'since' | 'until', value: unknown): Date | undefined {
  if (value === undefined) return undefined;
  const date = typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) invalid(field, `The field ${field} is not a valid ISO 8601 time.`);
  return date;
}

function encodeCursor(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url');
}

function decodeCursor(cursor: unknown): string {
  const id = typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (!hasIdPrefix(id, 'log')) invalid('cursor', 'The cursor is not valid.');
  return id;
}

/** Checks the filter. @throws {ZelkovaError} `invalid_input` for a field that is not valid. */
function checkFilter(filter: LogFilter): { limit: number; since?: Date; until?: Date; after?: string } {
  if (typeof filter !== 'object' || filter === null) invalid('filter', 'The filter is not an object.');
  const limit = filter.limit ?? LOG_QUERY_LIMIT_DEFAULT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LOG_QUERY_LIMIT_MAX) {
    invalid('limit', `The limit must be a whole number from 1 to ${LOG_QUERY_LIMIT_MAX}.`);
  }
  if (filter.kind !== undefined) {
    if (!Array.isArray(filter.kind) || filter.kind.length === 0) invalid('kind', 'The field kind must be a list of one or more log kinds.');
    for (const kind of filter.kind) {
      if (!(LOG_KINDS as readonly string[]).includes(kind)) invalid('kind', 'The field kind holds a value that is not a log kind.');
    }
  }
  if (filter.workflow !== undefined && (typeof filter.workflow !== 'string' || !isWorkflowName(filter.workflow))) {
    invalid('workflow', 'The field workflow is not a workflow name.');
  }
  if (filter.accountId !== undefined && (typeof filter.accountId !== 'string' || !hasIdPrefix(filter.accountId, 'acc'))) {
    invalid('accountId', 'The field accountId is not an account ID.');
  }
  const since = timeOf('since', filter.since);
  const until = timeOf('until', filter.until);
  const after = filter.cursor === undefined ? undefined : decodeCursor(filter.cursor);
  return {
    limit,
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

/** The view of a row, without `data`. */
function viewOf(row: Selectable<LogsTable>): LogView {
  const view: LogView = { id: row.id as LogId, at: row.at.toISOString(), kind: row.kind as LogKind, outcome: row.outcome };
  if (row.request_id !== null) view.requestId = row.request_id as RequestId;
  if (row.run_id !== null) view.runId = row.run_id as RunId;
  if (row.workflow !== null) view.workflow = row.workflow;
  if (row.account_id !== null) view.accountId = row.account_id as AccountId;
  if (row.name !== null) view.name = row.name;
  if (row.error_code !== null && isErrorCode(row.error_code)) view.errorCode = row.error_code;
  if (row.duration_ms !== null) view.durationMs = row.duration_ms;
  if (row.usage !== null) view.usage = row.usage;
  if (row.meta !== null) view.meta = row.meta;
  return view;
}

/**
 * `Logger.query`. It applies the read rules of SPECS.md, section "Logger", part "4. Behavior":
 *
 * 1. A filter with `runId`: the starter of the run, or an administrator in a session
 *    with `zelkova:runs-all`. Each other caller gets `not_found`.
 * 2. Each other filter needs `zelkova:logs` in a session. The `workflow` filter is one of them.
 * 3. `data` of a run entry goes to the starter and to administrators with
 *    `zelkova:runs-all`. `data` of an entry without a run goes to administrators only.
 * 4. The entries come newest first, with an opaque cursor.
 *
 * @throws {ZelkovaError} `invalid_input` for a filter that is not valid, `not_found`
 *   for a run that the caller may not see, and `permission_denied` without `zelkova:logs`.
 */
export async function queryLogs(context: QueryContext, actor: Caller, filter: LogFilter): Promise<LogPage> {
  const { db, crypto, reader } = context;
  const checked = checkFilter(filter);
  const runsAdmin =
    actor.via.kind === 'session' && (await reader.access.effectivePermissions(actor)).has(RUNS_ALL_PERMISSION);

  let starters = new Map<string, AccountId>();
  if (filter.runId !== undefined) {
    const runId = filter.runId;
    const known = typeof runId === 'string' && hasIdPrefix(runId, 'run') ? await reader.runStarters([runId]) : new Map<string, AccountId>();
    const starter = known.get(runId);
    // The same error for a run that does not exist and for a run of a different account.
    if (starter === undefined || (starter !== actor.accountId && !runsAdmin)) {
      throw new ZelkovaError('not_found', 'The run does not exist.', { runId });
    }
    starters = new Map([[runId, starter]]);
  } else {
    // Access management gives `zelkova:` permissions only to a caller in a session.
    await reader.access.require(actor, [LOGS_PERMISSION], { attempt: 'logs.query' });
  }

  let select = db.selectFrom('logs').selectAll();
  if (filter.runId !== undefined) select = select.where('run_id', '=', filter.runId);
  if (filter.workflow !== undefined) select = select.where('workflow', '=', filter.workflow);
  if (filter.accountId !== undefined) select = select.where('account_id', '=', filter.accountId);
  if (filter.kind !== undefined) select = select.where('kind', 'in', [...filter.kind]);
  if (checked.since !== undefined) select = select.where('at', '>=', checked.since);
  if (checked.until !== undefined) select = select.where('at', '<', checked.until);
  if (checked.after !== undefined) select = select.where('id', '<', checked.after);
  const rows = await select.orderBy('id', 'desc').limit(checked.limit + 1).execute();
  const page = rows.slice(0, checked.limit);

  // Rule 3 needs the starter of each run whose entry holds data, unless the reader sees each run.
  if (!runsAdmin && filter.runId === undefined) {
    const runIds = [...new Set(page.filter((row) => row.data_enc !== null && row.run_id !== null).map((row) => row.run_id as RunId))];
    if (runIds.length > 0) starters = new Map(await reader.runStarters(runIds));
  }
  const mayReadData = (row: Selectable<LogsTable>): boolean => {
    // A reader of an entry without a run holds `zelkova:logs` after rule 2, so the reader is an administrator.
    if (row.run_id === null) return true;
    return runsAdmin || starters.get(row.run_id) === actor.accountId;
  };

  const items = await Promise.all(
    page.map(async (row) => {
      const view = viewOf(row);
      if (row.data_enc !== null && mayReadData(row)) {
        try {
          view.data = await crypto.decrypt(row.data_enc, dataContext(row.id));
        } catch {
          // The store reports the failed blob on standard output. The entry shows without its data.
        }
      }
      return view;
    }),
  );
  const last = page[page.length - 1];
  return rows.length > checked.limit && last !== undefined ? { items, next: encodeCursor(last.id) } : { items };
}
