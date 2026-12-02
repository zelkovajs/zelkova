import { ZelkovaError, hasIdPrefix, isErrorCode, standardOutput, writeLine } from '../contracts/index.js';
import type { AccountId, Caller, Clock, OutputLine, RunId, WaitId } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import { RUN_STATUSES } from './migrations.js';
import type { RunStatus } from './migrations.js';
import { FINISHED_STATUSES } from './records.js';
import type { RunRecords, RunRow } from './records.js';
import type { EngineStep } from './executor.js';
import { stepViews } from './steps.js';
import type { RunView, Runs } from './types.js';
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
  /** Writes the `wait` entry of each answer. The default writes nothing. */
  logger?: Pick<Logger, 'write'>;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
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

/** The page size of the query behind `runs.list` with `waiting: 'mine'`, before the check of each wait. */
const WAITING_BATCH = 200;

/** The run service of SPECS.md, section "Router and runs": reads, lists, answers and settles runs. */
export function createRunService(options: RunServiceOptions): Runs {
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
      view.wait = {
        id: wait.id as WaitId,
        name: wait.name,
        question: await crypto.decrypt<string>(wait.question_enc, waitEncContext('question_enc', wait.id)),
        answerSchema: wait.answer_schema,
        timeoutAt: wait.timeout_at?.toISOString() ?? null,
        mayAnswer: sight.mayAnswer,
      };
    }
    return view;
  };

  const get = async (caller: Caller, id: RunId): Promise<RunView> => render(await visible(caller, id));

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
      const items = await Promise.all(page.map((row) => viewOf(records, row, true)));
      const last = page[page.length - 1];
      return rows.length > limit && last !== undefined ? { items, next: encodeCursor(last.id) } : { items };
    },

    async answer(caller, id, answer) {
      const row = typeof id === 'string' && hasIdPrefix(id, 'run') ? await records.read(id) : undefined;
      if (row === undefined) throw new ZelkovaError('not_found', 'The run does not exist.', { runId: id });
      const waitId = answer?.waitId;
      // Step 1: the run waits, and the wait ID names its open wait.
      const wait = await openWait(row);
      if (wait === undefined || wait.id !== waitId) {
        throw new ZelkovaError('conflict', 'The run has no open wait with this ID.', { runId: id, waitId });
      }
      // Step 2: the rule of the wait.
      if (!(await mayAnswer(caller, row, wait))) {
        throw new ZelkovaError('permission_denied', 'The caller may not answer this wait.', { runId: id, waitId });
      }
      // Step 3: the stored JSON Schema.
      const value = answer.value;
      checkAnswer(wait.answer_schema, value);
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch {
        text = undefined;
      }
      if (text === undefined) throw new ZelkovaError('invalid_input', 'The answer is not JSON.', { field: 'value' });

      // Step 4: the guarded update. Of two answers at once, one changes no row.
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
        accountId: row.caller_account_id as AccountId,
        name: wait.name,
        outcome: 'ok',
        meta: { event: 'answered', answeredBy: caller.accountId },
      });

      // Step 5: wake the run. The answer is already committed. If the message fails, the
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
