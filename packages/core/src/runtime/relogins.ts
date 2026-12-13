import { RELOGIN_PREFIX, writeLine } from '../contracts/index.js';
import type { AccountId, Clock, OutputLine, RunId } from '../contracts/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import type { ReloginRuleSource, Relogins } from './types.js';
import { waitEncContext, waitTopic } from './waits.js';

// The re-login waits of SPECS.md, section "Router and runs", part "4. Behavior"
// (Re-login waits), and section "Browser connections", part 4. The wrapper opens each
// wait. This file answers the waits of a connection and wakes their runs.

/** The question of a re-login wait. */
export function reloginQuestion(connection: string, loginViewUrl: string): string {
  return `Log in to ${connection} again. ${loginViewUrl}`;
}

/** The login view of the connection: `<publicUrl>/connections/<name>/login`. */
export function loginViewUrl(publicUrl: string, connection: string): string {
  return `${publicUrl}/connections/${connection}/login`;
}

/** The connection of a re-login wait `relogin:<connection>:<k>`, or `undefined` for each other wait. */
export function reloginConnection(waitName: string): string | undefined {
  if (!waitName.startsWith(RELOGIN_PREFIX)) return undefined;
  const end = waitName.lastIndexOf(':');
  return end > RELOGIN_PREFIX.length ? waitName.slice(RELOGIN_PREFIX.length, end) : undefined;
}

/** The pattern of the names of the re-login waits of a connection. A connection name has no `%` and no `_`. */
function namesOf(connection: string): string {
  return `${RELOGIN_PREFIX}${connection}:%`;
}

export interface ReloginService extends Relogins {
  /** The rule source that the browser module set, or null before it sets one. */
  source(): ReloginRuleSource | null;
}

export function createRelogins(options: {
  store: Pick<SystemStore, 'db' | 'crypto'>;
  logger: Pick<Logger, 'writeInTx'>;
  clock: Clock;
  /** Wakes a run at a wait: `Executor.send`. */
  send(runId: RunId, topic: string): Promise<void>;
  out: OutputLine;
}): ReloginService {
  const { store, logger, clock, out } = options;
  let ruleSource: ReloginRuleSource | null = null;

  return {
    source: () => ruleSource,

    setRuleSource(source) {
      ruleSource = source;
    },

    async answer(connection, by, tx) {
      const open = await tx
        .selectFrom('run_waits')
        .innerJoin('runs', 'runs.id', 'run_waits.run_id')
        .select(['run_waits.id', 'run_waits.run_id', 'run_waits.name', 'runs.workflow', 'runs.caller_account_id'])
        .where('run_waits.status', '=', 'open')
        .where('run_waits.name', 'like', namesOf(connection))
        .orderBy('run_waits.id')
        .execute();
      let answered = 0;
      for (const wait of open) {
        // The answer of a re-login wait is an empty object. The guard keeps a cancel or a timeout that came first.
        const answerEnc = await store.crypto.encrypt({}, waitEncContext('answer_enc', wait.id));
        const updated = await tx
          .updateTable('run_waits')
          .set({ status: 'answered', answer_enc: answerEnc, answered_by: by, answered_at: clock.now() })
          .where('id', '=', wait.id)
          .where('status', '=', 'open')
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) === 0) continue;
        answered += 1;
        await logger.writeInTx(tx, {
          kind: 'wait',
          runId: wait.run_id as RunId,
          workflow: wait.workflow,
          accountId: wait.caller_account_id as AccountId,
          name: wait.name,
          outcome: 'ok',
          meta: { event: 'answered', answeredBy: by },
        });
      }
      return answered;
    },

    async wake(connection) {
      const rows = await store.db
        .selectFrom('run_waits')
        .innerJoin('runs', 'runs.id', 'run_waits.run_id')
        .select(['run_waits.id', 'run_waits.run_id'])
        .where('runs.status', '=', 'waiting')
        .where('run_waits.status', '=', 'answered')
        .where('run_waits.delivered_at', 'is', null)
        .where('run_waits.name', 'like', namesOf(connection))
        .execute();
      for (const row of rows) {
        try {
          await options.send(row.run_id as RunId, waitTopic(row.id));
        } catch {
          // Sweeper task 3 wakes the run later.
          writeLine(out, 'runtime', 'warn', 'The runtime did not wake a run after a login. The sweeper wakes it later.', { runId: row.run_id });
        }
      }
    },
  };
}
