import type { Selectable } from 'kysely';
import { z } from 'zod';

import { ZelkovaError } from '../contracts/index.js';
import type { Clock, RunId, WaitId } from '../contracts/index.js';
import type { AnswerRule } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { EncContext, SystemStore } from '../store/index.js';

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
  /** The default answer. `undefined` means that the wait has none. */
  defaultAnswer?: unknown;
}

export interface WaitStore {
  /**
   * Step 1 of "Waits": inserts the wait as `open` and moves the run from `running` to
   * `waiting`. A second call for the same run and name keeps the first row.
   * @returns the ID of the wait row.
   */
  open(wait: NewWait): Promise<WaitId>;
  /** The status of the wait, or `undefined` if the row does not exist. */
  status(waitId: WaitId): Promise<WaitStatus | undefined>;
  /**
   * Step 4 of "Waits", for an answered wait: sets `delivered_at` and moves the run from
   * `waiting` back to `running`. Both updates are guarded, so a replay changes nothing.
   */
  deliver(runId: RunId, waitId: WaitId): Promise<void>;
  /** The decrypted answer of an answered wait. */
  answer(waitId: WaitId): Promise<unknown>;
  /** The open wait of the run, or `undefined` if the run has none. */
  openOf(runId: RunId): Promise<WaitRow | undefined>;
}

export interface WaitStoreOptions {
  store: Pick<SystemStore, 'db' | 'crypto'>;
  records: RunRecords;
  logger: Pick<Logger, 'write'>;
  clock: Clock;
}

export function createWaitStore(options: WaitStoreOptions): WaitStore {
  const { store, records, logger, clock } = options;
  const { db, crypto } = store;

  return {
    async open(wait) {
      const questionEnc = await crypto.encrypt(wait.question, waitEncContext('question_enc', wait.id));
      const defaultEnc =
        wait.defaultAnswer === undefined ? null : await crypto.encrypt(wait.defaultAnswer, waitEncContext('default_answer_enc', wait.id));
      const inserted = await db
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
          // The wait timeout arrives with issue #225.
          timeout_at: null,
          answer_enc: null,
          answered_by: null,
          answered_at: null,
          delivered_at: null,
        })
        .onConflict((oc) => oc.columns(['run_id', 'name']).doNothing())
        .returning('id')
        .executeTakeFirst();
      let id = inserted?.id as WaitId | undefined;
      if (id === undefined) {
        // A replay of the step after a crash finds the row of the first execution.
        const existing = await db
          .selectFrom('run_waits')
          .select('id')
          .where('run_id', '=', wait.runId)
          .where('name', '=', wait.name)
          .executeTakeFirstOrThrow();
        id = existing.id as WaitId;
      } else {
        logger.write({ kind: 'wait', runId: wait.runId, name: wait.name, outcome: 'ok', meta: { event: 'opened' } });
      }
      await records.transition({ id: wait.runId, from: 'running', to: 'waiting' });
      return id;
    },

    async status(waitId) {
      const row = await db.selectFrom('run_waits').select('status').where('id', '=', waitId).executeTakeFirst();
      return row?.status;
    },

    async deliver(runId, waitId) {
      await db
        .updateTable('run_waits')
        .set({ delivered_at: clock.now() })
        .where('id', '=', waitId)
        .where('status', '=', 'answered')
        .where('delivered_at', 'is', null)
        .execute();
      await records.transition({ id: runId, from: 'waiting', to: 'running' });
    },

    async answer(waitId) {
      const row = await db.selectFrom('run_waits').select('answer_enc').where('id', '=', waitId).executeTakeFirst();
      if (row?.answer_enc === null || row === undefined) {
        throw new ZelkovaError('internal', 'The wait has no answer.', { waitId });
      }
      return crypto.decrypt(row.answer_enc, waitEncContext('answer_enc', waitId));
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
