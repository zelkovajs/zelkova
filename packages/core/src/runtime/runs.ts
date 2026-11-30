import { ZelkovaError, hasIdPrefix, isErrorCode } from '../contracts/index.js';
import type { AccountId, Caller, Clock, RunId } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { SystemStore } from '../store/index.js';

import { RUN_STATUSES } from './migrations.js';
import type { RunStatus } from './migrations.js';
import { FINISHED_STATUSES } from './records.js';
import type { RunRecords, RunRow } from './records.js';
import type { RunView, Runs } from './types.js';

/** The permission that lets an administrator in a session read any run. */
export const RUNS_ALL = 'zelkova:runs-all' as const;

/** The message of an `internal` error in a run view. The stored message stays in `error_message_enc`. */
export const INTERNAL_MESSAGE = 'An internal error occurred.';

/** The page size of `runs.list` without a `limit`. */
export const LIST_LIMIT_DEFAULT = 50;
/** The largest page size of `runs.list`. It is the same as the largest `limit` of a `/v1` list. */
export const LIST_LIMIT_MAX = 200;
/** How often `runs.settle` reads the run again, in case it misses a notification. */
export const SETTLE_POLL_MS = 1_000;

export interface RunServiceOptions {
  store: Pick<SystemStore, 'db'>;
  records: RunRecords;
  access: Pick<AccessManagement, 'effectivePermissions' | 'require'>;
  clock: Clock;
  /** Registers a listener for each committed status change. Returns the function that removes it. */
  subscribe(listener: (id: RunId, status: RunStatus) => void): () => void;
}

/**
 * Makes the view of a run for a caller. With `full`, the view holds the result and
 * the error message. SPECS.md gives those only to the starter and to administrators.
 */
export async function viewOf(records: RunRecords, row: RunRow, full: boolean): Promise<RunView> {
  const view: RunView = {
    id: row.id as RunId,
    workflow: row.workflow,
    workflowVersion: row.workflow_version,
    status: row.status,
    trigger: row.trigger,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
  if (full && row.result_enc !== null) view.result = await records.result(row);
  if (row.error_code !== null && isErrorCode(row.error_code) && full) {
    // The message of an `internal` error describes a bug. The core contracts never show it to a caller.
    const message = row.error_code === 'internal' ? INTERNAL_MESSAGE : ((await records.errorMessage(row)) ?? '');
    view.error = { code: row.error_code, step: row.error_step, message };
  }
  if (row.cancel_reason !== null) view.cancelReason = row.cancel_reason;
  return view;
}

/** The run service of SPECS.md, section "Router and runs": reads, lists and settles runs. */
export function createRunService(options: RunServiceOptions): Runs {
  const { store, records, access, clock, subscribe } = options;
  const { db } = store;
  const listeners = new Set<(id: RunId, status: RunStatus) => void>();
  subscribe((id, status) => {
    for (const listener of listeners) {
      try {
        listener(id, status);
      } catch {
        // A listener that throws does not stop the other listeners.
      }
    }
  });

  const isAdministrator = async (caller: Caller): Promise<boolean> =>
    caller.via.kind === 'session' && (await access.effectivePermissions(caller)).has(RUNS_ALL);

  /**
   * Reads a run that the caller may see. In milestone 1 a run has no waits, so only the
   * starter and an administrator see it.
   * @throws {ZelkovaError} `not_found` if the run does not exist or the caller may not see it.
   */
  const visible = async (caller: Caller, id: RunId): Promise<RunRow> => {
    const row = typeof id === 'string' && hasIdPrefix(id, 'run') ? await records.read(id) : undefined;
    if (row !== undefined && (row.caller_account_id === caller.accountId || (await isAdministrator(caller)))) return row;
    throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
  };

  const get = async (caller: Caller, id: RunId): Promise<RunView> => viewOf(records, await visible(caller, id), true);

  return {
    get,

    async list(caller, query) {
      const limit = query.limit ?? LIST_LIMIT_DEFAULT;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
        throw new ZelkovaError('invalid_input', `The limit must be a whole number from 1 to ${LIST_LIMIT_MAX}.`, { field: 'limit' });
      }
      if (query.status !== undefined && !RUN_STATUSES.includes(query.status)) {
        throw new ZelkovaError('invalid_input', 'The status is not a run status.', { field: 'status' });
      }
      if (query.account !== undefined && !hasIdPrefix(query.account, 'acc')) {
        throw new ZelkovaError('invalid_input', 'The account is not an account ID.', { field: 'account' });
      }
      if (query.waiting !== undefined && query.waiting !== 'mine') {
        throw new ZelkovaError('invalid_input', "The field waiting must be 'mine'.", { field: 'waiting' });
      }
      const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      // Access management gives `zelkova:` permissions only to a caller in a session.
      if (query.all === true || query.account !== undefined) {
        await access.require(caller, [RUNS_ALL], { attempt: 'runs.list' });
      }
      // Milestone 1 has no waits, so no run has an open wait that the caller may answer.
      if (query.waiting === 'mine') return { items: [] };

      let select = db.selectFrom('runs').selectAll();
      if (query.account !== undefined) select = select.where('caller_account_id', '=', query.account);
      else if (query.all !== true) select = select.where('caller_account_id', '=', caller.accountId);
      if (query.workflow !== undefined) select = select.where('workflow', '=', query.workflow);
      if (query.status !== undefined) select = select.where('status', '=', query.status);
      if (after !== undefined) select = select.where('id', '<', after);
      const rows = await select.orderBy('id', 'desc').limit(limit + 1).execute();

      const page = rows.slice(0, limit);
      const items = await Promise.all(page.map((row) => viewOf(records, row, true)));
      const last = page[page.length - 1];
      return rows.length > limit && last !== undefined ? { items, next: encodeCursor(last.id) } : { items };
    },

    async settle(caller, id, ms, known) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new ZelkovaError('invalid_input', 'The settle time must be 0 or more milliseconds.', { field: 'ms' });
      }
      if (known !== undefined && !RUN_STATUSES.includes(known)) {
        throw new ZelkovaError('invalid_input', 'The known status is not a run status.', { field: 'status' });
      }
      const ready = (status: RunStatus): boolean => (known === undefined ? settled(status) : changed(status, known));
      let view = await get(caller, id);
      if (ready(view.status)) return view;
      const deadline = clock.now().getTime() + ms;

      for (;;) {
        const remaining = deadline - clock.now().getTime();
        if (remaining <= 0) return view;
        await new Promise<void>((resolve) => {
          const done = (): void => {
            timer.cancel();
            unsubscribe();
            resolve();
          };
          const timer = clock.setTimeout(done, Math.min(SETTLE_POLL_MS, remaining));
          const unsubscribe = subscribe((changedId, status) => {
            if (changedId === id && ready(status)) done();
          });
        });
        view = await get(caller, id);
        if (ready(view.status)) return view;
      }
    },

    onChange(listener) {
      listeners.add(listener);
    },
  };
}

function settled(status: RunStatus): boolean {
  return status === 'waiting' || FINISHED_STATUSES.includes(status);
}

/** True if the status differs from the status that the client knows, or if the run is finished. */
function changed(status: RunStatus, known: RunStatus): boolean {
  return status !== known || FINISHED_STATUSES.includes(status);
}

/** The cursor is the ID of the last run on the page, in base64url. Callers treat it as opaque. */
function encodeCursor(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): string {
  const id = typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (!hasIdPrefix(id, 'run')) throw new ZelkovaError('invalid_input', 'The cursor is not valid.', { field: 'cursor' });
  return id;
}

/**
 * The account that started each run. A run that does not exist has no item in the map.
 * The logger's query reads the starters through this function, because the logger does
 * not read the `runs` table.
 */
export async function runStarters(store: Pick<SystemStore, 'db'>, ids: readonly RunId[]): Promise<ReadonlyMap<string, AccountId>> {
  if (ids.length === 0) return new Map();
  const rows = await store.db.selectFrom('runs').select(['id', 'caller_account_id']).where('id', 'in', [...ids]).execute();
  return new Map(rows.map((row) => [row.id, row.caller_account_id as AccountId]));
}
