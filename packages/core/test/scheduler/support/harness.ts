import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../../src/contracts/index.js';
import type { AccountId, Caller, Clock, RunId, Schedule, ScheduleInput } from '../../../src/contracts/index.js';
import { Workflow, Zelkova, ZelkovaModule, defineRoles } from '../../../src/index.js';
import type { RunningModules, StartedApplication, WorkflowContext } from '../../../src/index.js';
import { configFile, migrated, newDatabase, newProject, testOptions } from '../../support/app.js';
import type { Database, Project } from '../../support/app.js';

// A full application for the tests of the scheduler. The clock moves only when a test
// sets it, and the tests run each tick with `scheduler.tick()`.

export const PUBLIC_URL = 'https://zelkova.test';
export const PASSWORD = 'correct horse battery';

@Workflow({ name: 'hourly-report', description: 'Writes the report of one hour.', input: z.object({ region: z.string() }), version: 1, permissions: ['reports:run'] })
export class HourlyReport {
  async run(input: { region: string }): Promise<unknown> {
    return { region: input.region };
  }
}

/** A run that does not end until a person answers its wait. */
@Workflow({ name: 'long-report', description: 'Waits for a person.', input: z.object({}), version: 1, permissions: ['reports:run'] })
export class LongReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.waitForInput({ name: 'done', question: 'Done?', schema: z.object({ done: z.boolean() }) });
  }
}

@Workflow({ name: 'payroll', description: 'Runs the payroll.', input: z.object({}), version: 1, permissions: ['finance:run'] })
export class Payroll {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.section('Pay', async () => null);
  }
}

@ZelkovaModule({
  workflows: [HourlyReport, LongReport, Payroll],
  roles: defineRoles({ reporter: ['reports:run'], payroll: ['finance:run'] }),
})
class SchedulerModule {}

/** A clock that moves only when the test sets it. Its timers are real. */
export interface SetClock extends Clock {
  set(iso: string): void;
}

function setClock(start: string): SetClock {
  let now = Date.parse(start);
  return {
    now: () => new Date(now),
    setTimeout: (callback, ms) => systemClock.setTimeout(callback, ms),
    sleep: (ms, signal) => systemClock.sleep(ms, signal),
    set(iso) {
      now = Date.parse(iso);
    },
  };
}

export interface SchedulerHarness {
  db: Database;
  app: StartedApplication;
  modules: RunningModules;
  clock: SetClock;
  /** The owner Alice, in a session. She holds zelkova:schedules. */
  alice: Caller;
  aliceCookie: string;
  /** A service account with the role `reporter`. */
  reporter: AccountId;
  /** Creates a schedule as Alice. */
  create(input: Partial<ScheduleInput>): Promise<Schedule>;
  /** Runs one tick. */
  tick(): Promise<void>;
  /** The runs of the schedule, oldest first. */
  runsOf(schedule: Schedule): Promise<{ id: RunId; trigger: string; caller_account_id: string; caller: { via: { kind: string; scheduleId?: string } } }[]>;
  firingsOf(schedule: Schedule): Promise<{ due_at: string; outcome: string; run_id: string | null; error_code: string | null }[]>;
  /** Waits until the run is no longer queued or running. */
  settled(runId: RunId): Promise<string>;
  close(): Promise<void>;
}

const ids = createIdGenerator(systemClock);

export async function newSchedulerHarness(start: string, config: Record<string, unknown> = {}): Promise<SchedulerHarness> {
  const db = await newDatabase();
  const project: Project = await newProject({
    'zelkova.config.ts': configFile({
      server: { publicUrl: PUBLIC_URL, port: 0 },
      logs: { stdout: false, batchSize: 1 },
      // The owner Alice signs in with a password only.
      identity: { requireMfaForAdmins: false },
      // The tests run each tick themselves.
      scheduler: { tick: '1h' },
      ...config,
    }),
  });
  await migrated(db, project.dir);
  const clock = setClock(start);
  const app = await Zelkova.create(SchedulerModule, {
    ...testOptions(db, project.dir),
    clock,
    // The heartbeat and the sweeper use real time, so a jump of the test clock does not look like a lost instance.
    instanceLockClock: systemClock,
  });
  await app.start();
  const modules = app.modules()!;

  const { account, inviteUrl } = await modules.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const response = await modules.server.fastify.inject({
    method: 'POST',
    url: `/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`,
    headers: { origin: PUBLIC_URL, 'content-type': 'application/json' },
    payload: JSON.stringify({ password: PASSWORD }),
  });
  if (response.statusCode !== 200) throw new Error(`The invitation failed: ${response.statusCode} ${response.body}`);
  const setCookie = response.headers['set-cookie'];
  const aliceCookie = (Array.isArray(setCookie) ? setCookie : [String(setCookie)]).map((c) => c.split(';')[0]).join('; ');
  const alice: Caller = { accountId: account.id, accountKind: 'person', via: { kind: 'session' } };

  const reporter = ids('acc') as AccountId;
  await db.pg.query(
    `insert into accounts (id, kind, display_name, service_name, status, system_role) values ($1, 'service', 'Reporter', 'reporter', 'active', 'member')`,
    [reporter],
  );
  await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'reporter', $2)`, [reporter, account.id]);

  let n = 0;
  return {
    db,
    app,
    modules,
    clock,
    alice,
    aliceCookie,
    reporter,
    create: (input) =>
      modules.access.scope(() =>
        modules.scheduler.admin.create(alice, {
          name: `schedule-${(n += 1)}`,
          workflow: 'hourly-report',
          input: { region: 'kr' },
          when: { cron: '0 * * * *' },
          runAs: reporter,
          ...input,
        }),
      ),
    tick: () => modules.scheduler.tick(),
    async runsOf(schedule) {
      const { rows } = await db.pg.query<{ id: RunId; trigger: string; caller_account_id: string; caller: { via: { kind: string; scheduleId?: string } } }>(
        `select id, trigger, caller_account_id, caller from runs where caller->'via'->>'scheduleId' = $1 order by id`,
        [schedule.id],
      );
      return rows;
    },
    async firingsOf(schedule) {
      const { rows } = await db.pg.query<{ due_at: Date; outcome: string; run_id: string | null; error_code: string | null }>(
        `select due_at, outcome, run_id, error_code from schedule_firings where schedule_id = $1 order by due_at`,
        [schedule.id],
      );
      return rows.map((row) => ({ ...row, due_at: new Date(row.due_at).toISOString() }));
    },
    async settled(runId) {
      for (let i = 0; i < 200; i += 1) {
        const row = await modules.runtime.records.read(runId);
        if (row !== undefined && row.status !== 'queued' && row.status !== 'running') return row.status;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`The run ${runId} did not settle.`);
    },
    async close() {
      await app.stop();
      await project.remove();
      await db.close();
    },
  };
}
