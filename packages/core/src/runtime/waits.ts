import type { Selectable } from 'kysely';
import { z } from 'zod';

import { ZelkovaError } from '../contracts/index.js';
import type { AccountId, Clock, RunId, WaitId } from '../contracts/index.js';
import type { AnswerRule } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { Database, EncContext, SystemStore, Transaction } from '../store/index.js';

import type { RunWaitsTable, WaitStatus } from './migrations.js';
import type { RunRecords } from './records.js';

export type WaitRow = Selectable<RunWaitsTable>;

/** The topic of the message that wakes a run at a wait: `wait:<wait id>`. */
export function waitTopic(waitId: string): string {
  return `wait:${waitId}`;
}

/** The encryption context of an encrypted column of `run_waits`. */
export function waitEncContext(column: 'question_enc' | 'answer_enc' | 'default_answer_enc', waitId: string): EncContext {
  return { table: 'run_waits', column, rowId: waitId };
}

/** What the wrapper writes for a new wait. */
export interface NewWait {
  id: WaitId;
  runId: RunId;
  name: string;
  question: string;
  answerSchema: object;
  answerableBy: AnswerRule;
  /** The tool of an approval wait. */
  tool?: string;
  /** The default answer. `undefined` means that the wait has none. */
  defaultAnswer?: unknown;
  /** The time in epoch milliseconds after which the wait times out. `undefined` means that the wait never times out. */
  timeoutAtMs?: number;
}

/** The rule of a re-login wait, from the rule source in the transaction of the insert. */
export type ReloginRule = (tx: Transaction<Database>) => Promise<AnswerRule | 'retry' | null>;

/**
 * What the read of a wait gives. `expired` is an open wait whose `timeout_at` has passed.
 * For an open wait, `leftMs` is the time until `timeout_at`, or absent if the wait has
 * no timeout.
 */
export type WaitState =
  | { state: 'open'; leftMs?: number }
  | { state: 'expired' | 'answered' | 'timed_out' | 'cancelled' | 'missing' };

/** The result of the close of a wait: how the wait ended. */
export type WaitEnd = 'answered' | 'timed_out' | 'cancelled';

export interface WaitStore {
  /**
   * Opens a wait: inserts the wait as `open` and moves the run from `running` to
   * `waiting`. A second call for the same run and name keeps the first row.
   * @returns the ID of the wait row.
   */
  open(wait: NewWait): Promise<WaitId>;
  /**
   * Opens a re-login wait. In one transaction, it asks the rule and inserts
   * the wait with the rule and `humanOnly`. A replay finds the row of the first execution
   * and does not ask again.
   * @returns the ID of the wait row; 'retry' or null, from the rule, when no wait opens.
   */
  openRelogin(wait: Omit<NewWait, 'answerableBy'>, rule: ReloginRule): Promise<WaitId | 'retry' | null>;
  /** The status of the wait, or `undefined` if the row does not exist. */
  status(waitId: WaitId): Promise<WaitStatus | undefined>;
  /** The state of the wait at the time of the clock. */
  read(waitId: WaitId): Promise<WaitState>;
  /**
   * Closes the wait and sets `delivered_at`.
   *
   * - An answered wait moves the run from `waiting` back to `running`.
   * - An open wait timed out. With a default answer, the wait becomes `answered` with the
   *   default and no `answered_by`, and the run moves back to `running`. Without one, the
   *   wait becomes `timed_out` and the run moves from `waiting` to `failed` with `timeout`.
   *
   * Each update is guarded on the status, so an answer at the moment of the timeout is
   * not lost, and a replay changes nothing.
   */
  close(close: { runId: RunId; waitId: WaitId; name: string; retentionMs: number }): Promise<WaitEnd>;
  /** The decrypted answer of an answered wait, and the account that answered it. A default answer has no account. */
  answer(waitId: WaitId): Promise<{ value: unknown; answeredBy: AccountId | null }>;
  /** The open wait of the run, or `undefined` if the run has none. */
  openOf(runId: RunId): Promise<WaitRow | undefined>;
}

export interface WaitStoreOptions {
  store: Pick<SystemStore, 'db' | 'crypto' | 'transaction'>;
  records: RunRecords;
  logger: Pick<Logger, 'write'>;
  clock: Clock;
}

export function createWaitStore(options: WaitStoreOptions): WaitStore {
  const { store, records, logger, clock } = options;
  const { db, crypto } = store;

  const idOf = async (on: Pick<SystemStore, 'db'>['db'] | Transaction<Database>, wait: Pick<NewWait, 'runId' | 'name'>): Promise<WaitId | undefined> =>
    (await on.selectFrom('run_waits').select('id').where('run_id', '=', wait.runId).where('name', '=', wait.name).executeTakeFirst())?.id as
      | WaitId
      | undefined;

  /** Inserts the wait as `open`. A second call for the same run and name keeps the first row. */
  const insert = async (on: Pick<SystemStore, 'db'>['db'] | Transaction<Database>, wait: NewWait, meta: Record<string, boolean> = {}): Promise<WaitId> => {
    const questionEnc = await crypto.encrypt(wait.question, waitEncContext('question_enc', wait.id));
    const defaultEnc =
      wait.defaultAnswer === undefined ? null : await crypto.encrypt(wait.defaultAnswer, waitEncContext('default_answer_enc', wait.id));
    const inserted = await on
      .insertInto('run_waits')
      .values({
        id: wait.id,
        run_id: wait.runId,
        name: wait.name,
        status: 'open',
        question_enc: questionEnc,
        answer_schema: JSON.stringify(wait.answerSchema),
        answerable_by: JSON.stringify(wait.answerableBy),
        default_answer_enc: defaultEnc,
        timeout_at: wait.timeoutAtMs === undefined ? null : new Date(wait.timeoutAtMs),
        answer_enc: null,
        answered_by: null,
        answered_at: null,
        delivered_at: null,
        ...(wait.tool !== undefined ? { tool: wait.tool } : {}),
      })
      .onConflict((oc) => oc.columns(['run_id', 'name']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted === undefined) {
      // A replay of the step after a crash finds the row of the first execution.
      const existing = await idOf(on, wait);
      if (existing === undefined) throw new ZelkovaError('internal', 'The wait does not exist.', { wait: wait.name });
      return existing;
    }
    logger.write({ kind: 'wait', runId: wait.runId, name: wait.name, outcome: 'ok', meta: { event: 'opened', ...meta } });
    return inserted.id as WaitId;
  };

  return {
    async open(wait) {
      const id = await insert(db, wait);
      await records.transition({ id: wait.runId, from: 'running', to: 'waiting' });
      return id;
    },

    async openRelogin(wait, rule) {
      const opened = await store.transaction(async (tx) => {
        const existing = await idOf(tx, wait);
        if (existing !== undefined) return existing;
        const answerableBy = await rule(tx);
        if (answerableBy === null || answerableBy === 'retry') return answerableBy;
        // A connection with no owner, or with a suspended owner, sends its waits to the administrators.
        return insert(tx, { ...wait, answerableBy: { ...answerableBy, humanOnly: true } }, 'permission' in answerableBy ? { noOwner: true } : {});
      });
      if (opened !== null && opened !== 'retry') await records.transition({ id: wait.runId, from: 'running', to: 'waiting' });
      return opened;
    },

    async status(waitId) {
      const row = await db.selectFrom('run_waits').select('status').where('id', '=', waitId).executeTakeFirst();
      return row?.status;
    },

    async read(waitId) {
      const row = await db.selectFrom('run_waits').select(['status', 'timeout_at']).where('id', '=', waitId).executeTakeFirst();
      if (row === undefined) return { state: 'missing' };
      if (row.status !== 'open') return { state: row.status };
      if (row.timeout_at === null) return { state: 'open' };
      const leftMs = new Date(row.timeout_at).getTime() - clock.now().getTime();
      return leftMs > 0 ? { state: 'open', leftMs } : { state: 'expired' };
    },

    async close({ runId, waitId, name, retentionMs }) {
      const row = await db.selectFrom('run_waits').select(['status', 'default_answer_enc']).where('id', '=', waitId).executeTakeFirst();
      if (row === undefined) throw new ZelkovaError('internal', 'The wait does not exist.', { waitId });
      const now = clock.now();
      if (row.status === 'open') {
        // The caller closes an open wait only after its timeout. The guard keeps an answer
        // that arrives at the same moment: the update then changes no row.
        if (row.default_answer_enc !== null) {
          const value = await crypto.decrypt(row.default_answer_enc, waitEncContext('default_answer_enc', waitId));
          const answerEnc = await crypto.encrypt(value, waitEncContext('answer_enc', waitId));
          const defaulted = await db
            .updateTable('run_waits')
            .set({ status: 'answered', answer_enc: answerEnc, answered_by: null, answered_at: now })
            .where('id', '=', waitId)
            .where('status', '=', 'open')
            .executeTakeFirst();
          if (Number(defaulted.numUpdatedRows) > 0) {
            logger.write({ kind: 'wait', runId, name, outcome: 'ok', meta: { event: 'timed-out', default: true } });
          }
        } else {
          const timedOut = await db
            .updateTable('run_waits')
            .set({ status: 'timed_out', delivered_at: now })
            .where('id', '=', waitId)
            .where('status', '=', 'open')
            .executeTakeFirst();
          if (Number(timedOut.numUpdatedRows) > 0) {
            logger.write({ kind: 'wait', runId, name, outcome: 'error', errorCode: 'timeout', meta: { event: 'timed-out' } });
          }
        }
      }

      // Read the status again: an answer or a cancel can have won the race.
      const { status } = await db.selectFrom('run_waits').select('status').where('id', '=', waitId).executeTakeFirstOrThrow();
      if (status === 'answered') {
        await db
          .updateTable('run_waits')
          .set({ delivered_at: now })
          .where('id', '=', waitId)
          .where('status', '=', 'answered')
          .where('delivered_at', 'is', null)
          .execute();
        await records.transition({ id: runId, from: 'waiting', to: 'running' });
        return 'answered';
      }
      if (status === 'timed_out') {
        // A replay after a crash finds the wait closed and does this change again. The guard keeps it to one change.
        await records.transition({
          id: runId,
          from: 'waiting',
          to: 'failed',
          error: { code: 'timeout', step: name, message: `The wait "${name}" timed out without an answer.` },
          retentionMs,
        });
        return 'timed_out';
      }
      if (status === 'cancelled') return 'cancelled';
      throw new ZelkovaError('internal', 'The wait is still open before its timeout.', { waitId });
    },

    async answer(waitId) {
      const row = await db.selectFrom('run_waits').select(['answer_enc', 'answered_by']).where('id', '=', waitId).executeTakeFirst();
      if (row?.answer_enc === null || row === undefined) {
        throw new ZelkovaError('internal', 'The wait has no answer.', { waitId });
      }
      const value = await crypto.decrypt(row.answer_enc, waitEncContext('answer_enc', waitId));
      return { value, answeredBy: row.answered_by as AccountId | null };
    },

    openOf(runId) {
      return db.selectFrom('run_waits').selectAll().where('run_id', '=', runId).where('status', '=', 'open').executeTakeFirst();
    },
  };
}

/** The answer rule of a stored wait. */
export function answerRuleOf(row: Pick<WaitRow, 'answerable_by'>): AnswerRule {
  return row.answerable_by as AnswerRule;
}

/**
 * Checks a value against the stored JSON Schema of a wait. The check uses the JSON
 * Schema, not the zod schema, because the code of the workflow can run on a different
 * instance. The run parses the answer again with the zod schema when it resumes.
 * @throws {ZelkovaError} `invalid_input` with the issues in `details.issues`.
 */
export function checkAnswer(schema: object, value: unknown): void {
  let parsed: z.ZodSafeParseResult<unknown>;
  try {
    parsed = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(value);
  } catch {
    throw new ZelkovaError('internal', 'The answer schema of the wait is not a JSON Schema that the runtime can read.');
  }
  if (!parsed.success) {
    throw new ZelkovaError('invalid_input', 'The answer does not match the answer schema of the wait.', {
      issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path.map(String), message: issue.message })),
    });
  }
}
