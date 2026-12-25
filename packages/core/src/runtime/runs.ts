import { ZelkovaError, hasIdPrefix, isErrorCode, standardOutput, writeLine } from '../contracts/index.js';
import type { AccountId, CancelReason, Caller, Clock, OutputLine, RunId, WaitId } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import { LOST, unlessLost } from '../store/index.js';
import type { SystemStore } from '../store/index.js';

import { RUN_STATUSES } from './migrations.js';
import type { RunStatus } from './migrations.js';
import { FINISHED_STATUSES } from './records.js';
import type { RunRecords, RunRow } from './records.js';
import type { EngineStep } from './executor.js';
import { readRunStats } from './stats.js';
import { sectionViews } from './sections.js';
import { stepViews } from './steps.js';
import type { RunView, Runs } from './types.js';
import { loginViewUrl, reloginConnection } from './relogins.js';
import { answerRuleOf, checkAnswer, waitEncContext, waitTopic } from './waits.js';
import type { WaitRow } from './waits.js';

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
/** The longest reason of `runs.cancel`, in characters. */
export const CANCEL_REASON_MAX = 500;
/** The cancel reason of each unfinished run of an account that identity suspended. */
export const ACCOUNT_SUSPENDED_REASON = 'account-suspended' satisfies CancelReason;

export interface RunServiceOptions {
  store: Pick<SystemStore, 'db' | 'crypto' | 'transaction'>;
  records: RunRecords;
  access: Pick<AccessManagement, 'effectivePermissions' | 'require' | 'mayAnswer'>;
  clock: Clock;
  /** Registers a listener for each committed status change. Returns the function that removes it. */
  subscribe(listener: (id: RunId, status: RunStatus) => void): () => void;
  /**
   * Wakes a run at a wait: `Executor.send`. `runs.answer` calls it after the commit of
   * the answer. Without it, the run reads its wait again only when the engine lets it.
   */
  send?(runId: RunId, topic: string): Promise<void>;
  /** Reads the steps that the engine saved for a run: `Executor.steps`. Without it, a run has no steps. */
  steps?(runId: RunId): Promise<EngineStep[]>;
  /**
   * Cancels the engine workflow of a run: `Executor.cancel`. `runs.cancel` calls it after
   * the commit of the cancel. Without it, the run stops only at its next status check.
   */
  cancel?(runId: RunId): Promise<void>;
  /** How long a run stays after it ends, in milliseconds. A cancel sets `purge_after` from it. */
  retentionMs(row: RunRow): number;
  /** `runtime.instanceTimeout` in milliseconds. `runs.stats` marks an instance lost after it. */
  instanceTimeoutMs: number;
  /** `server.publicUrl` with no trailing slash, for the link of a re-login wait. */
  publicUrl?: string;
  /** Writes the `wait` entry of each answer. The default writes nothing. */
  logger?: Pick<Logger, 'write'>;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
}

/**
 * Makes the view of a run for a caller. With `full`, the view holds the result and
 * the error message. Only the starter and the administrators get those.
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
    // Model names only, which are not organization data. So each caller who may read the run sees them.
    restrictedModels: row.restricted_models,
    // Context names come from the code, so they are not organization data either.
    restrictedContexts: row.restricted_contexts,
  };
  // A lost master key: a lost value does not fail the view.
  const lost: NonNullable<RunView['lost']> = [];
  if (full && row.result_enc !== null) {
    const result = await unlessLost(records.result(row));
    if (result === LOST) lost.push('result');
    else view.result = result;
  }
  if (row.error_code !== null && isErrorCode(row.error_code) && full) {
    // The message of an `internal` error describes a bug. The core contracts never show it to a caller.
    const message = row.error_code === 'internal' ? INTERNAL_MESSAGE : await unlessLost(records.errorMessage(row));
    if (message === LOST) lost.push('error.message');
    view.error = { code: row.error_code, step: row.error_step, message: message === LOST ? '' : (message ?? '') };
  }
  if (row.cancel_reason !== null) view.cancelReason = row.cancel_reason;
  if (lost.length > 0) view.lost = lost;
  return view;
}

/** The page size of the query behind `runs.list` with `waiting: 'mine'`, before the check of each wait. */
const WAITING_BATCH = 200;

/** The run service, with the cancel of the runs of an account. The runtime keeps that method for itself. */
export interface RunService extends Runs {
  /**
   * Cancels each unfinished run of the account with the reason, as `runs.cancel` does.
   * The runtime calls it when identity emits `account.suspended`.
   * @returns the number of runs that this call cancelled.
   */
  cancelAccount(accountId: AccountId, reason: string): Promise<number>;
  /**
   * Cancels the run of the row with the reason, as `runs.cancel` does, with no check of
   * the caller. Sweeper task 4 calls it.
   * @returns true if this call cancelled the run.
   */
  cancelRun(row: RunRow, reason: string): Promise<boolean>;
}

/** The run service: reads, lists, answers, cancels and settles runs. */
export function createRunService(options: RunServiceOptions): RunService {
  const { store, records, access, clock, subscribe } = options;
  const { db, crypto } = store;
  const out = options.out ?? standardOutput;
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

  /** The open wait of a waiting run, or `undefined`. */
  const openWait = async (row: RunRow): Promise<WaitRow | undefined> =>
    row.status !== 'waiting'
      ? undefined
      : db.selectFrom('run_waits').selectAll().where('run_id', '=', row.id).where('status', '=', 'open').executeTakeFirst();

  const mayAnswer = (caller: Caller, row: RunRow, wait: WaitRow): Promise<boolean> =>
    access.mayAnswer(caller, answerRuleOf(wait), row.caller_account_id as AccountId);

  /** What a caller may see of a run: all of it, only the wait, or nothing. */
  interface Sight {
    row: RunRow;
    wait: WaitRow | undefined;
    full: boolean;
    mayAnswer: boolean;
  }

  const sightOf = async (caller: Caller, row: RunRow): Promise<Sight | undefined> => {
    const wait = await openWait(row);
    const answerer = wait !== undefined && (await mayAnswer(caller, row, wait));
    const full = row.caller_account_id === caller.accountId || (await isAdministrator(caller));
    return full || answerer ? { row, wait, full, mayAnswer: answerer } : undefined;
  };

  /**
   * Reads a run that the caller may see: the starter, a caller who may answer its open
   * wait, and an administrator in a session see it.
   * @throws {ZelkovaError} `not_found` if the run does not exist or the caller may not see it.
   */
  const visible = async (caller: Caller, id: RunId): Promise<Sight> => {
    const row = typeof id === 'string' && hasIdPrefix(id, 'run') ? await records.read(id) : undefined;
    const sight = row === undefined ? undefined : await sightOf(caller, row);
    if (sight !== undefined) return sight;
    throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
  };

  /** The view of the run. An answerer who is not the starter or an administrator sees the question, but not the result or the error message. */
  const render = async (sight: Sight): Promise<RunView> => {
    const view = await viewOf(records, sight.row, sight.full);
    if (sight.wait !== undefined) {
      const wait = sight.wait;
      // A lost question (#710) does not fail the view, the waiting list or the inbox. The person can still answer.
      const question = await unlessLost(crypto.decrypt<string>(wait.question_enc, waitEncContext('question_enc', wait.id)));
      if (question === LOST) view.lost = [...(view.lost ?? []), 'wait.question'];
      view.wait = {
        id: wait.id as WaitId,
        name: wait.name,
        question: question === LOST ? '' : question,
        answerSchema: wait.answer_schema,
        timeoutAt: wait.timeout_at?.toISOString() ?? null,
        mayAnswer: sight.mayAnswer,
      };
      const connection = reloginConnection(wait.name);
      if (connection !== undefined) view.wait.relogin = { connection, loginViewUrl: loginViewUrl(options.publicUrl ?? '', connection) };
    }
    return view;
  };

  const get = async (caller: Caller, id: RunId): Promise<RunView> => render(await visible(caller, id));

  /**
   * Cancellation. The guarded
   * update moves the run to `cancelled` and cancels its open wait in one transaction. If
   * the status changed first, the update reads the run again and tries again. Then the
   * engine cancels its workflow.
   * @returns the row after the cancel, and true if this call cancelled the run.
   */
  const cancelRow = async (first: RunRow, reason: string): Promise<{ row: RunRow; cancelled: boolean }> => {
    let row = first;
    for (;;) {
      if (FINISHED_STATUSES.includes(row.status)) return { row, cancelled: false };
      const changed = await records.transition({
        id: row.id as RunId,
        workflow: row.workflow,
        from: row.status,
        to: 'cancelled',
        cancelReason: reason,
        retentionMs: options.retentionMs(row),
      });
      const next = await records.read(row.id as RunId);
      if (next === undefined) return { row, cancelled: false };
      row = next;
      if (changed) break;
    }
    // The run record is final now. If the engine call fails, the wrapper still stops at
    // its next status check, and the sweeper fails nothing, because the run is finished.
    try {
      await options.cancel?.(row.id as RunId);
    } catch {
      writeLine(out, 'runtime', 'warn', 'The engine did not cancel the workflow of a cancelled run. The run stops at its next check.', {
        runId: row.id,
      });
    }
    return { row, cancelled: true };
  };

  /** The runs with an open wait that the caller may answer, newest first. */
  const waitingFor = async (
    caller: Caller,
    query: { workflow?: string; status?: RunStatus },
    after: string | undefined,
    limit: number,
  ): Promise<{ items: RunView[]; next?: string }> => {
    if (query.status !== undefined && query.status !== 'waiting') return { items: [] };
    const found: Sight[] = [];
    let cursor = after;
    // The rule of each wait needs access management, so the query reads batches and checks each wait.
    for (;;) {
      let select = db
        .selectFrom('runs')
        .innerJoin('run_waits', 'run_waits.run_id', 'runs.id')
        .selectAll('runs')
        .where('runs.status', '=', 'waiting')
        .where('run_waits.status', '=', 'open');
      if (query.workflow !== undefined) select = select.where('runs.workflow', '=', query.workflow);
      if (cursor !== undefined) select = select.where('runs.id', '<', cursor);
      const rows = await select.orderBy('runs.id', 'desc').limit(WAITING_BATCH).execute();
      for (const row of rows) {
        const wait = await openWait(row);
        if (wait === undefined || !(await mayAnswer(caller, row, wait))) continue;
        const full = row.caller_account_id === caller.accountId || (await isAdministrator(caller));
        found.push({ row, wait, full, mayAnswer: true });
        if (found.length > limit) break;
      }
      const last = rows[rows.length - 1];
      if (found.length > limit || rows.length < WAITING_BATCH || last === undefined) break;
      cursor = last.id;
    }
    const page = found.slice(0, limit);
    const items = await Promise.all(page.map(render));
    const last = page[page.length - 1];
    return found.length > limit && last !== undefined ? { items, next: encodeCursor(last.row.id) } : { items };
  };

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
      if (query.waiting === 'mine') return waitingFor(caller, query, after, limit);

      let select = db.selectFrom('runs').selectAll();
      if (query.account !== undefined) select = select.where('caller_account_id', '=', query.account);
      else if (query.all !== true) select = select.where('caller_account_id', '=', caller.accountId);
      if (query.workflow !== undefined) select = select.where('workflow', '=', query.workflow);
      if (query.status !== undefined) select = select.where('status', '=', query.status);
      if (after !== undefined) select = select.where('id', '<', after);
      const rows = await select.orderBy('id', 'desc').limit(limit + 1).execute();

      const page = rows.slice(0, limit);
      // Only the queries that need zelkova:runs-all name the starter of each run (#708).
      const admin = query.all === true || query.account !== undefined;
      const items = await Promise.all(
        page.map(async (row) => {
          const view = await viewOf(records, row, true);
          return admin ? { ...view, accountId: row.caller_account_id as AccountId } : view;
        }),
      );
      const last = page[page.length - 1];
      return rows.length > limit && last !== undefined ? { items, next: encodeCursor(last.id) } : { items };
    },

    async answer(caller, id, answer) {
      const row = typeof id === 'string' && hasIdPrefix(id, 'run') ? await records.read(id) : undefined;
      if (row === undefined) throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
      const waitId = answer?.waitId;
      // The run waits, and the wait ID names its open wait.
      const wait = await openWait(row);
      if (wait === undefined || wait.id !== waitId) {
        throw new ZelkovaError('conflict', 'The run has no open wait with this ID.', { runId: id, waitId });
      }
      // The rule of the wait.
      if (!(await mayAnswer(caller, row, wait))) {
        throw new ZelkovaError('permission_denied', 'The caller may not answer this wait.', { runId: id, waitId });
      }
      // Only a saved session ends a re-login wait, so a form or a chat answer cannot end it.
      if (reloginConnection(wait.name) !== undefined) {
        throw new ZelkovaError('invalid_input', 'This wait ends when a person logs in to the connection again.', {
          runId: id,
          waitId,
          reason: 'login_required',
        });
      }
      // The stored JSON Schema.
      const value = answer.value;
      checkAnswer(wait.answer_schema, value);
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch {
        text = undefined;
      }
      if (text === undefined) throw new ZelkovaError('invalid_input', 'The answer is not JSON.', { field: 'value' });

      // The guarded update. Of two answers at once, one changes no row.
      const answerEnc = await crypto.encrypt(JSON.parse(text) as unknown, waitEncContext('answer_enc', wait.id));
      const updated = await store.transaction((tx) =>
        tx
          .updateTable('run_waits')
          .set({ status: 'answered', answer_enc: answerEnc, answered_by: caller.accountId, answered_at: clock.now() })
          .where('id', '=', wait.id)
          .where('status', '=', 'open')
          .returning('id')
          .executeTakeFirst(),
      );
      if (updated === undefined) throw new ZelkovaError('conflict', 'The wait is no longer open.', { runId: id, waitId });
      options.logger?.write({
        kind: 'wait',
        runId: row.id as RunId,
        workflow: row.workflow,
        accountId: row.caller_account_id as AccountId,
        name: wait.name,
        outcome: 'ok',
        meta: { event: 'answered', answeredBy: caller.accountId },
      });

      // Wake the run. The answer is already committed. If the message fails, the
      // run reads its wait again later, so the answer stays valid.
      try {
        await options.send?.(row.id as RunId, waitTopic(wait.id));
      } catch {
        writeLine(out, 'runtime', 'warn', 'The runtime did not wake a run after an answer. The run reads its wait again later.', {
          runId: row.id,
        });
      }
      const after = await records.read(row.id as RunId);
      const sight = after === undefined ? undefined : await sightOf(caller, after);
      // The answerer can lose the sight of the run when the wait closes. Then the view holds only what the answer changed.
      return sight !== undefined ? render(sight) : viewOf(records, after ?? row, false);
    },

    async cancel(caller, id, reason) {
      if (reason !== undefined && (typeof reason !== 'string' || reason.trim() === '' || reason.length > CANCEL_REASON_MAX)) {
        throw new ZelkovaError('invalid_input', `The reason must be a text of 1 to ${CANCEL_REASON_MAX} characters.`, { field: 'reason' });
      }
      const row = typeof id === 'string' && hasIdPrefix(id, 'run') ? await records.read(id) : undefined;
      if (row === undefined) throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
      // The starter, or an administrator in a session with zelkova:runs-all, may cancel.
      const starter = row.caller_account_id === caller.accountId;
      if (!starter && !(await isAdministrator(caller))) {
        // A caller who may answer the wait sees the run, so that caller learns that the cancel needs more.
        if ((await sightOf(caller, row)) === undefined) throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
        throw new ZelkovaError('permission_denied', 'Only the starter or an administrator may cancel the run.', { runId: id });
      }
      // A finished run does not change, and the caller gets it as it is.
      const { row: after } = await cancelRow(row, reason ?? (starter ? ('user' satisfies CancelReason) : ('admin' satisfies CancelReason)));
      return render({ row: after, wait: await openWait(after), full: true, mayAnswer: false });
    },

    async cancelAccount(accountId, reason) {
      const rows = await db
        .selectFrom('runs')
        .selectAll()
        .where('caller_account_id', '=', accountId)
        .where('status', 'in', ['queued', 'running', 'waiting'])
        .orderBy('id')
        .execute();
      let count = 0;
      for (const row of rows) {
        if ((await cancelRow(row, reason)).cancelled) count += 1;
      }
      return count;
    },

    cancelRun: async (row, reason) => (await cancelRow(row, reason)).cancelled,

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

    async steps(caller, id) {
      // Only the starter and an administrator in a session see the steps. A caller who may
      // answer the wait sees the run, but not its steps, so that caller gets not_found too.
      const row = typeof id === 'string' && hasIdPrefix(id, 'run') ? await records.read(id) : undefined;
      if (row === undefined || (row.caller_account_id !== caller.accountId && !(await isAdministrator(caller)))) {
        throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
      }
      const engineSteps = (await options.steps?.(row.id as RunId)) ?? [];
      return stepViews(crypto, row, engineSteps);
    },

    async sections(caller, id) {
      // A caller who may answer the open wait sees the names and the status of the sections, but no waits.
      const { row, full } = await visible(caller, id);
      const engineSteps = (await options.steps?.(row.id as RunId)) ?? [];
      const waits = await db.selectFrom('run_waits').select(['name', 'status', 'tool']).where('run_id', '=', row.id).execute();
      const views = sectionViews(row.status, engineSteps, waits);
      return full ? views : views.map(({ name, status }) => ({ name, status }));
    },

    async stats(caller) {
      await access.require(caller, [RUNS_ALL], { attempt: 'runs.stats' });
      return readRunStats(store, clock, options.instanceTimeoutMs);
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
