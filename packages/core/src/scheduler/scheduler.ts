import { sql } from 'kysely';
import type { Selectable } from 'kysely';

import { FINISHED_STATUSES, SCHEDULES_PERMISSION, ZelkovaError, createIdGenerator, isValidName, standardOutput, systemClock, toZelkovaError, writeLine } from '../contracts/index.js';
import type {
  AccountId,
  Caller,
  Clock,
  Firing,
  FiringPage,
  IdGenerator,
  OutputLine,
  RequestId,
  RunId,
  RunStatus,
  Schedule,
  ScheduleId,
  ScheduleInput,
  StartableWorkflow,
  Timer,
} from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { Router, WorkflowDefinition, WorkflowRegistry } from '../runtime/index.js';
import { LOST, unlessLost } from '../store/index.js';
import type { EncContext, StoreContribution, SystemStore, Transaction } from '../store/index.js';

import { checkCron, nextDue } from './cron.js';
import { schedulerMigrations, schedulerRetention } from './migrations.js';
import type { SchedulesTable } from './migrations.js';
import { resolveSchedulerSettings } from './settings.js';
import type { SchedulerSettingsInput } from './settings.js';

// The scheduler of SPECS.md, section "Scheduled tasks". Decision 0004 chose the tick of
// the spec over the scheduled workflows of DBOS.

/**
 * The columns that a save writes from what the administrator sends. A tick writes the due
 * times and the last run, and it can disable a one-time schedule.
 */
const SETTABLE = ['name', 'workflow', 'input_enc', 'cron', 'timezone', 'run_at', 'run_as', 'missed', 'overlap', 'enabled', 'paused_reason'] as const;

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a instanceof Date || b instanceof Date) return a !== null && b !== null && new Date(a as Date).getTime() === new Date(b as Date).getTime();
  if (Buffer.isBuffer(a) || a instanceof Uint8Array) return b instanceof Uint8Array && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
  return a === b;
};

export const SCHEDULER_MODULE = 'scheduler';
export { SCHEDULES_PERMISSION };
/** The most schedules that one tick claims. */
export const CLAIM_LIMIT = 50;
/** The most due times of one schedule that one tick handles. The next tick handles the rest. */
export const MAX_DUE_TIMES = 1_000;
/** The size of one page of `firings`. */
export const FIRINGS_PAGE = 50;

export const schedulerContribution: StoreContribution = {
  module: SCHEDULER_MODULE,
  migrations: schedulerMigrations,
  retention: schedulerRetention,
};

/** Every method needs zelkova:schedules in a session and writes an admin log entry. */
export interface SchedulerAdmin {
  list(actor: Caller): Promise<Schedule[]>;
  /** An addition to the spec: one schedule, for `GET /v1/admin/schedules/{id}`. */
  get(actor: Caller, id: ScheduleId): Promise<Schedule>;
  create(actor: Caller, input: ScheduleInput): Promise<Schedule>;
  update(actor: Caller, id: ScheduleId, changes: Partial<ScheduleInput>): Promise<Schedule>;
  remove(actor: Caller, id: ScheduleId): Promise<void>;
  fireNow(actor: Caller, id: ScheduleId): Promise<Firing>;
  firings(actor: Caller, id: ScheduleId, cursor?: string): Promise<FiringPage>;
  /**
   * An addition to the spec: each workflow that a schedule can name, with its input schema,
   * for `GET /v1/admin/schedules/workflows`. The list does not depend on the permissions of
   * the actor. It writes no log entry, as `list` does not.
   */
  workflows(actor: Caller): Promise<StartableWorkflow[]>;
}

/**
 * Milestone 7: the records that a module keeps, such as the session check of a browser
 * connection. No admin check and no admin entry: the module writes its own admin entry
 * for the change that caused it.
 */
export interface ManagedSchedules {
  /**
   * Creates or replaces the record with this name. It is enabled, except while the
   * `runAs` account is not active: then it stays disabled with `paused_reason`
   * `account-suspended`.
   * @throws {ZelkovaError} `invalid_input` for a bad cron expression, time zone, input or account.
   */
  put(module: 'browser', input: ScheduleInput, tx?: Transaction): Promise<Schedule>;
  /** Removes the record with this name, if the module keeps it. */
  remove(module: 'browser', name: string, tx?: Transaction): Promise<void>;
}

export interface RunningScheduler {
  admin: SchedulerAdmin;
  managed: ManagedSchedules;
  /**
   * Disables each enabled schedule that runs as the account, with the reason
   * `account-suspended` and an admin log entry. The application calls it on `account.suspended`.
   * @returns the number of schedules that the call disabled.
   */
  pauseSchedulesOf(accountId: AccountId): Promise<number>;
  /** Runs one tick now, after the current tick. For tests. */
  tick(): Promise<void>;
  /**
   * Resolves when the current tick ends, with the ticks and the started runs since the
   * previous call. The testing module waits for it after each timer. After a tick that
   * started no run, it needs no settle of the runs.
   */
  idle(): Promise<{ ticks: number; started: number }>;
  /** Stops the ticks, and waits for the current tick. */
  close(): Promise<void>;
}

export interface SchedulerOptions {
  store: Pick<SystemStore, 'db' | 'transaction' | 'crypto'>;
  logger: Pick<Logger, 'writeInTx'>;
  access: Pick<AccessManagement, 'scope' | 'require'>;
  router: Pick<Router, 'submit'>;
  workflows: Pick<WorkflowRegistry, 'get' | 'all'>;
  /** The `scheduler` section of the configuration. */
  settings?: SchedulerSettingsInput;
  /** The clock of the due times and of the tick timer. The testing module gives its test clock, so `clock.advance` fires the ticks. */
  clock?: Clock;
  ids?: IdGenerator;
  /** Receives the error lines. The default writes to standard output. */
  out?: OutputLine;
}

type ScheduleRow = Selectable<SchedulesTable>;

/** A due time to fire, after the tick or `fireNow` recorded its firing row. */
interface DueFiring {
  scheduleId: ScheduleId;
  dueAt: Date;
  workflow: string;
  inputEnc: Buffer;
  runAs: AccountId;
  managedBy: 'browser' | null;
}

const MISSED = ['skip', 'catch-up'] as const;
const OVERLAP = ['skip', 'queue', 'parallel'] as const;

function encContext(id: string): EncContext {
  return { table: 'schedules', column: 'input_enc', rowId: id };
}

function invalid(field: string, message: string): never {
  throw new ZelkovaError('invalid_input', message, { field });
}

function notFound(id: unknown): never {
  throw new ZelkovaError('not_found', 'The schedule does not exist.', { scheduleId: id });
}

/** A person changes a record of a module only through that module. */
function refuseManaged(row: { managed_by: 'browser' | null }): void {
  if (row.managed_by === null) return;
  throw new ZelkovaError('conflict', `The ${row.managed_by} module keeps this schedule. Change it through the ${row.managed_by} module.`, {
    reason: 'managed',
    managedBy: row.managed_by,
  });
}

/** The idempotency key of a firing: `<schedule id>:<due time ISO>`. */
export function firingKey(scheduleId: string, dueAt: Date): string {
  return `${scheduleId}:${dueAt.toISOString()}`;
}

/** Creates the scheduler and starts its tick on this instance. The first tick comes one `scheduler.tick` after the start. */
export function createScheduler(options: SchedulerOptions): RunningScheduler {
  const settings = resolveSchedulerSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createIdGenerator(clock);
  const out = options.out ?? standardOutput;
  const { store, logger, access, router, workflows } = options;

  const requireAdmin = (actor: Caller, attempt: string): Promise<void> =>
    access.scope(() => access.require(actor, [SCHEDULES_PERMISSION], { attempt }));

  // SPECS.md, section System store, part "A lost master key": a lost input does not fail the view.
  const toSchedule = async (row: ScheduleRow): Promise<Schedule> => {
    const input = await unlessLost(store.crypto.decrypt(row.input_enc, encContext(row.id)));
    const schedule: Schedule = {
      id: row.id as ScheduleId,
      name: row.name,
      workflow: row.workflow,
      input: input === LOST ? null : input,
      when: row.cron !== null ? { cron: row.cron, timezone: row.timezone } : { at: row.run_at!.toISOString() },
      runAs: row.run_as as AccountId,
      missed: row.missed,
      overlap: row.overlap,
      enabled: row.enabled,
      nextDueAt: row.next_due_at?.toISOString() ?? null,
      pausedReason: row.paused_reason,
      lastRunId: (row.last_run_id as RunId | null) ?? null,
      managedBy: row.managed_by,
    };
    if (input === LOST) schedule.lost = ['input'];
    return schedule;
  };

  const rowOf = async (id: unknown): Promise<ScheduleRow> => {
    const row =
      typeof id === 'string' ? await store.db.selectFrom('schedules').selectAll().where('id', '=', id).executeTakeFirst() : undefined;
    return row ?? notFound(id);
  };

  /** The caller of each run of a schedule. */
  const callerOf = async (scheduleId: ScheduleId, runAs: AccountId): Promise<Caller> => {
    const account = await store.db.selectFrom('accounts').select('kind').where('id', '=', runAs).executeTakeFirst();
    return { accountId: runAs, accountKind: account?.kind ?? 'person', via: { kind: 'schedule', scheduleId } };
  };

  /** The first due time from now: the next one of a cron expression, or the time of a one-off. */
  const firstDue = (when: ScheduleInput['when'], now: Date): Date => {
    if ('cron' in when) return new Date(nextDue(when.cron, when.timezone ?? 'UTC', now.getTime())!);
    return new Date(when.at);
  };

  /**
   * The checks of a save that need no account: the workflow exists, the input passes its
   * schema, and the timetable and the policies parse. Only a module record can name a
   * built-in workflow.
   * @returns the workflow.
   * @throws {ZelkovaError} `invalid_input`.
   */
  const checkTimetable = (input: ScheduleInput, now: Date, builtIn: boolean): WorkflowDefinition => {
    const workflow = typeof input.workflow === 'string' ? workflows.get(input.workflow) : undefined;
    if (workflow === undefined || (workflow.managedBy !== undefined) !== builtIn) {
      invalid('workflow', `The workflow "${String(input.workflow)}" does not exist.`);
    }
    const parsed = workflow.input.safeParse(input.input);
    if (!parsed.success) {
      throw new ZelkovaError('invalid_input', 'The input does not match the input schema of the workflow.', {
        field: 'input',
        issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path.map(String), message: issue.message })),
      });
    }
    const when = input.when as unknown;
    if (typeof when !== 'object' || when === null) invalid('when', 'The field when needs a cron expression or a time.');
    if ('cron' in when) {
      const { cron, timezone } = when as { cron: unknown; timezone?: unknown };
      if (typeof cron !== 'string') invalid('when.cron', 'The cron expression is not a string.');
      if (timezone !== undefined && typeof timezone !== 'string') invalid('when.timezone', 'The time zone is not a string.');
      checkCron(cron, timezone ?? 'UTC', now.getTime());
    } else if ('at' in when) {
      const { at } = when as { at: unknown };
      if (typeof at !== 'string' || Number.isNaN(new Date(at).getTime())) invalid('when.at', 'The field at is not an ISO 8601 time.');
    } else {
      invalid('when', 'The field when needs a cron expression or a time.');
    }
    if (!MISSED.includes(input.missed!)) invalid('missed', 'The field missed is skip or catch-up.');
    if (!OVERLAP.includes(input.overlap!)) invalid('overlap', 'The field overlap is skip, queue or parallel.');
    if (typeof input.enabled !== 'boolean') invalid('enabled', 'The field enabled is true or false.');
    return workflow;
  };

  /**
   * The checks on save of SPECS.md: the workflow exists, the input passes its schema, the
   * cron expression and the time zone parse, and `runAs` is an active account that may
   * start the workflow now.
   * @throws {ZelkovaError} `invalid_input`, or `permission_denied` that names the account.
   */
  const check = async (id: ScheduleId, input: ScheduleInput, now: Date): Promise<void> => {
    if (typeof input.name !== 'string' || !isValidName(input.name)) {
      invalid('name', 'The name of a schedule uses lower-case letters, digits, "-" and "_", and starts with a letter.');
    }
    // A built-in workflow is not a workflow of the application, so a person cannot schedule it.
    const workflow = checkTimetable(input, now, false);
    const runAs = input.runAs;
    const account =
      typeof runAs === 'string' ? await store.db.selectFrom('accounts').select(['kind', 'status']).where('id', '=', runAs).executeTakeFirst() : undefined;
    if (account?.status !== 'active') invalid('runAs', `The account "${String(runAs)}" is not an active account.`);
    const caller: Caller = { accountId: runAs, accountKind: account.kind, via: { kind: 'schedule', scheduleId: id } };
    try {
      await access.scope(() => access.require(caller, workflow.permissions, { attempt: `workflow:${workflow.name}` }));
    } catch (error) {
      if (!(error instanceof ZelkovaError) || error.code !== 'permission_denied') throw error;
      throw new ZelkovaError(
        'permission_denied',
        `The account "${runAs}" may not start the workflow "${workflow.name}".`,
        { ...error.details, field: 'runAs', accountId: runAs },
        { cause: error },
      );
    }
  };

  /** The schedule input with each default of the spec. */
  const withDefaults = (input: ScheduleInput): Required<ScheduleInput> => ({
    ...input,
    missed: input.missed ?? 'skip',
    overlap: input.overlap ?? 'skip',
    enabled: input.enabled ?? true,
  });

  /** The columns of a checked input. */
  const columnsOf = async (id: ScheduleId, input: Required<ScheduleInput>, now: Date) => {
    const cron = 'cron' in input.when ? input.when : null;
    return {
      name: input.name,
      workflow: input.workflow,
      input_enc: await store.crypto.encrypt(input.input, encContext(id)),
      cron: cron?.cron ?? null,
      timezone: cron?.timezone ?? 'UTC',
      run_at: 'at' in input.when ? new Date(input.when.at) : null,
      run_as: input.runAs,
      missed: input.missed,
      overlap: input.overlap,
      enabled: input.enabled,
      next_due_at: input.enabled ? firstDue(input.when, now) : null,
    };
  };

  const nameFree = async (tx: Transaction, name: string, id: string): Promise<void> => {
    const used = await tx.selectFrom('schedules').select('id').where('name', '=', name).where('id', '!=', id).executeTakeFirst();
    if (used !== undefined) throw new ZelkovaError('conflict', 'A different schedule uses this name.', { field: 'name', reason: 'name_in_use' });
  };

  // ------------------------------------------------------------------ firing

  /** Records the run of a firing, and sets `last_run_id` to the newest run of the schedule. */
  const recordRun = async (scheduleId: ScheduleId, dueAt: Date, runId: RunId): Promise<void> => {
    await store.db
      .updateTable('schedule_firings')
      .set({ run_id: runId })
      .where('schedule_id', '=', scheduleId)
      .where('due_at', '=', dueAt)
      .where('run_id', 'is', null)
      .execute();
    await sql`update schedules set last_run_id = (
        select run_id from schedule_firings where schedule_id = ${scheduleId} and run_id is not null order by due_at desc limit 1
      ) where id = ${scheduleId}`.execute(store.db);
  };

  /**
   * Submits the run of a recorded firing, and records the run ID or the error code. The
   * idempotency key makes a second submit of one firing return the first run.
   */
  const fire = async (due: DueFiring): Promise<Firing> => {
    const dueAt = due.dueAt;
    let runId: RunId;
    try {
      const caller = await callerOf(due.scheduleId, due.runAs);
      const input = await store.crypto.decrypt(due.inputEnc, encContext(due.scheduleId));
      const { run } = await access.scope(() =>
        router.submit({
          requestId: ids('req') as RequestId,
          receivedAt: clock.now().toISOString(),
          trigger: 'schedule',
          caller,
          workflow: due.workflow,
          input,
          idempotencyKey: firingKey(due.scheduleId, dueAt),
          ...(due.managedBy !== null ? { managedBy: due.managedBy } : {}),
        }),
      );
      runId = run.id;
    } catch (error) {
      const code = toZelkovaError(error).code;
      await store.db
        .updateTable('schedule_firings')
        .set({ outcome: 'failed', error_code: code })
        .where('schedule_id', '=', due.scheduleId)
        .where('due_at', '=', dueAt)
        .where('run_id', 'is', null)
        .execute();
      return { dueAt: dueAt.toISOString(), outcome: 'failed', runId: null, errorCode: code };
    }
    await recordRun(due.scheduleId, dueAt, runId);
    started += 1;
    return { dueAt: dueAt.toISOString(), outcome: 'started', runId, errorCode: null };
  };

  /** Inserts a firing row. Returns false if the row exists already, for example from a different instance. */
  const insertFiring = async (tx: Transaction, scheduleId: string, dueAt: Date, outcome: Firing['outcome'], now: Date): Promise<boolean> => {
    const inserted = await tx
      .insertInto('schedule_firings')
      .values({
        schedule_id: scheduleId,
        due_at: dueAt,
        outcome,
        run_id: null,
        error_code: null,
        created_at: now,
        purge_after: new Date(now.getTime() + settings.historyRetentionMs),
      })
      .onConflict((conflict) => conflict.columns(['schedule_id', 'due_at']).doNothing())
      .returning('seq')
      .executeTakeFirst();
    return inserted !== undefined;
  };

  /** True if the previous run of the schedule has not finished, or a firing still has no run ID. */
  const previousUnfinished = async (tx: Transaction, row: ScheduleRow): Promise<boolean> => {
    if (row.last_run_id !== null) {
      const run = await tx.selectFrom('runs').select('status').where('id', '=', row.last_run_id).executeTakeFirst();
      if (run !== undefined && !FINISHED_STATUSES.includes(run.status as RunStatus)) return true;
    }
    const pending = await tx
      .selectFrom('schedule_firings')
      .select('seq')
      .where('schedule_id', '=', row.id)
      .where('outcome', '=', 'started')
      .where('run_id', 'is', null)
      .executeTakeFirst();
    return pending !== undefined;
  };

  /**
   * Steps 1 to 3 and 5 of the tick for one claimed schedule, inside the claim
   * transaction. Returns the due times to fire. Their firing rows exist when the
   * transaction commits, so the router call (step 4) runs after the commit.
   */
  const plan = async (tx: Transaction, row: ScheduleRow, now: Date): Promise<DueFiring[]> => {
    // Step 1: the due times from next_due_at up to now.
    const dues: Date[] = [];
    let next = row.next_due_at;
    while (next !== null && next <= now && dues.length < MAX_DUE_TIMES) {
      dues.push(next);
      const following = row.cron === null ? null : nextDue(row.cron, row.timezone, next.getTime());
      next = following === null ? null : new Date(following);
    }
    const graceStart = now.getTime() - settings.missedGraceMs;
    const missed = dues.filter((due) => due.getTime() < graceStart);
    const fresh = dues.filter((due) => due.getTime() >= graceStart);

    // Step 2: missed due times. A catch-up schedule keeps the newest ones. If more missed
    // due times follow this batch, the newest ones are in a later batch, so this batch keeps none.
    const moreMissed = next !== null && next.getTime() < graceStart;
    const kept = row.missed === 'catch-up' && !moreMissed ? missed.slice(Math.max(0, missed.length - settings.maxCatchUp)) : [];
    const skippedMissed = missed.slice(0, missed.length - kept.length);

    // Step 3: the overlap policy. A due time that waits for the previous run is never missed.
    const candidates = [...(row.queued_due_at !== null ? [row.queued_due_at] : []), ...kept, ...fresh];
    let toFire: Date[] = [];
    let skippedOverlap: Date[] = [];
    let queued: Date | null = row.queued_due_at;
    if (candidates.length > 0) {
      const busy = row.overlap !== 'parallel' && (await previousUnfinished(tx, row));
      if (!busy && row.overlap === 'queue') {
        // One run starts. The next due time waits for it, and each later one is skipped.
        toFire = candidates.slice(0, 1);
        queued = candidates[1] ?? null;
        skippedOverlap = candidates.slice(2);
      } else if (!busy) {
        toFire = candidates;
        queued = null;
      } else if (row.overlap === 'skip') {
        skippedOverlap = candidates;
        queued = null;
      } else {
        // At most one firing waits. Each later due time is skipped.
        queued = candidates[0]!;
        skippedOverlap = candidates.slice(1);
      }
    }

    for (const due of skippedMissed) await insertFiring(tx, row.id, due, 'skipped-missed', now);
    for (const due of skippedOverlap) await insertFiring(tx, row.id, due, 'skipped-overlap', now);
    const firing: DueFiring[] = [];
    for (const due of toFire) {
      if (await insertFiring(tx, row.id, due, 'started', now)) {
        firing.push({ scheduleId: row.id as ScheduleId, dueAt: due, workflow: row.workflow, inputEnc: row.input_enc, runAs: row.run_as as AccountId, managedBy: row.managed_by });
      }
    }

    // Step 5: the next due time. A one-off schedule disables itself after its due time.
    const done = row.cron === null && next === null && queued === null;
    await tx
      .updateTable('schedules')
      .set({ next_due_at: next, queued_due_at: queued, ...(done ? { enabled: false } : {}) })
      .where('id', '=', row.id)
      .execute();
    return firing;
  };

  /** Fires each firing that has a row but no run ID: an instance stopped between the router call and the record. */
  const retryPending = async (): Promise<void> => {
    const rows = await store.db
      .selectFrom('schedule_firings as f')
      .innerJoin('schedules as s', 's.id', 'f.schedule_id')
      .select(['f.schedule_id', 'f.due_at', 's.workflow', 's.input_enc', 's.run_as', 's.managed_by'])
      .where('f.outcome', '=', 'started')
      .where('f.run_id', 'is', null)
      .orderBy('f.due_at')
      .limit(CLAIM_LIMIT)
      .execute();
    for (const row of rows) {
      await fire({
        scheduleId: row.schedule_id as ScheduleId,
        dueAt: row.due_at,
        workflow: row.workflow,
        inputEnc: row.input_enc,
        runAs: row.run_as as AccountId,
        managedBy: row.managed_by,
      });
    }
  };

  /** One tick of SPECS.md. Each instance runs it every `scheduler.tick`. */
  const tickOnce = async (): Promise<void> => {
    await retryPending();
    const now = clock.now();
    const due = await store.transaction(async (tx) => {
      const rows = await tx
        .selectFrom('schedules')
        .selectAll()
        .where('enabled', '=', true)
        .where((eb) => eb.or([eb('next_due_at', '<=', now), eb('queued_due_at', 'is not', null)]))
        .orderBy('next_due_at')
        .forUpdate()
        .skipLocked()
        .limit(CLAIM_LIMIT)
        .execute();
      const list: DueFiring[] = [];
      for (const row of rows) list.push(...(await plan(tx, row, now)));
      return list;
    });
    for (const firing of due) await fire(firing);
  };

  let closed = false;
  let ticks = 0;
  let started = 0;
  let timer: Timer | null = null;
  let current: Promise<void> = Promise.resolve();

  /** Runs `fn` after the current tick. Two ticks of one instance never overlap. */
  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    const next = current.then(fn);
    current = next.catch(() => {});
    return next;
  };

  const schedule = (): void => {
    if (closed) return;
    timer = clock.setTimeout(() => {
      timer = null;
      void enqueue(async () => {
        ticks += 1;
        try {
          await tickOnce();
        } catch (error) {
          writeLine(out, 'scheduler', 'error', 'The tick of the scheduler failed. The next tick tries again.', { error: (error as Error).message });
        } finally {
          schedule();
        }
      });
    }, settings.tickMs);
  };
  schedule();

  // ------------------------------------------------------------------ admin

  /** Writes the admin entry of a change of a schedule. */
  const audit = (tx: Transaction, actor: AccountId, action: string, id: string, meta: Record<string, string | number | boolean> = {}) =>
    logger.writeInTx(tx, { kind: 'admin', accountId: actor, outcome: 'ok', meta: { action, target: id, ...meta } });

  const admin: SchedulerAdmin = {
    async list(actor) {
      await requireAdmin(actor, 'admin:schedules');
      const rows = await store.db.selectFrom('schedules').selectAll().orderBy('name').execute();
      return Promise.all(rows.map(toSchedule));
    },

    async get(actor, id) {
      await requireAdmin(actor, 'admin:schedules');
      return toSchedule(await rowOf(id));
    },

    async create(actor, input) {
      await requireAdmin(actor, 'admin:schedules');
      const id = ids('sch') as ScheduleId;
      const now = clock.now();
      const full = withDefaults(input ?? ({} as ScheduleInput));
      await check(id, full, now);
      const columns = await columnsOf(id, full, now);
      const row = await store.transaction(async (tx) => {
        await nameFree(tx, full.name, id);
        const inserted = await tx
          .insertInto('schedules')
          .values({ id, ...columns, paused_reason: null, last_run_id: null, queued_due_at: null, created_by: actor.accountId, updated_by: actor.accountId, created_at: now, updated_at: now })
          .returningAll()
          .executeTakeFirstOrThrow();
        await audit(tx, actor.accountId, 'schedule.create', id, { name: full.name, workflow: full.workflow, runAs: full.runAs });
        return inserted;
      });
      return toSchedule(row);
    },

    async update(actor, id, changes) {
      await requireAdmin(actor, 'admin:schedules');
      const beforeRow = await rowOf(id);
      refuseManaged(beforeRow);
      const before = await toSchedule(beforeRow);
      if (before.lost !== undefined && changes.input === undefined) {
        throw new ZelkovaError('invalid_input', 'The input of the schedule is lost after zelkova keys reset. Send a new input with the change.', {
          field: 'input',
          reason: 'data_key_lost',
        });
      }
      const now = clock.now();
      const full = withDefaults({ ...before, ...changes } as ScheduleInput);
      await check(id, full, now);
      const columns = await columnsOf(id, full, now);
      // A change that keeps the timetable keeps next_due_at, so a due time that waits for the next tick still fires.
      if (changes.when === undefined && full.enabled === before.enabled) columns.next_due_at = before.nextDueAt === null ? null : new Date(before.nextDueAt);
      const row = await store.transaction(async (tx) => {
        const locked = await tx.selectFrom('schedules').select(SETTABLE).where('id', '=', id).forUpdate().executeTakeFirst();
        if (locked === undefined) notFound(id);
        // The columns come from the row read before the lock. If a different change came in
        // between, they hold old values, so refuse rather than lose that change.
        if (SETTABLE.some((column) => !sameValue(locked[column], beforeRow[column]))) {
          throw new ZelkovaError('conflict', 'A different change to the schedule came in first. Read it again, then try again.', { reason: 'changed' });
        }
        // A firing without a run ID is submitted again with the current workflow, input and
        // account. So these fields stay until the firing has its run.
        const changesRun = changes.workflow !== undefined || changes.input !== undefined || changes.runAs !== undefined;
        const pending = await tx
          .selectFrom('schedule_firings')
          .select('seq')
          .where('schedule_id', '=', id)
          .where('outcome', '=', 'started')
          .where('run_id', 'is', null)
          .executeTakeFirst();
        if (changesRun && pending !== undefined) {
          throw new ZelkovaError('conflict', 'A firing of the schedule has no run yet. Try again in a few seconds.', { reason: 'firing_pending' });
        }
        await nameFree(tx, full.name, id);
        const updated = await tx
          .updateTable('schedules')
          .set({
            ...columns,
            // An enabled schedule has no pause reason. A disabled one keeps no waiting due time.
            ...(full.enabled ? { paused_reason: null } : { queued_due_at: null }),
            updated_by: actor.accountId,
            updated_at: now,
          })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await audit(tx, actor.accountId, 'schedule.update', id, {
          before: before.enabled ? 'enabled' : 'disabled',
          after: full.enabled ? 'enabled' : 'disabled',
        });
        return updated;
      });
      return toSchedule(row);
    },

    async remove(actor, id) {
      await requireAdmin(actor, 'admin:schedules');
      refuseManaged(await rowOf(id));
      await store.transaction(async (tx) => {
        const deleted =
          typeof id === 'string'
            ? await tx.deleteFrom('schedules').where('id', '=', id).where('managed_by', 'is', null).returning('name').executeTakeFirst()
            : undefined;
        if (deleted === undefined) notFound(id);
        await audit(tx, actor.accountId, 'schedule.remove', id, { name: deleted.name });
      });
    },

    async fireNow(actor, id) {
      await requireAdmin(actor, 'admin:schedules');
      const row = await rowOf(id);
      refuseManaged(row);
      const now = clock.now();
      const inserted = await store.transaction(async (tx) => {
        const recorded = await insertFiring(tx, row.id, now, 'started', now);
        if (recorded) await audit(tx, actor.accountId, 'schedule.fire-now', row.id, { dueAt: now.toISOString() });
        return recorded;
      });
      if (!inserted) throw new ZelkovaError('conflict', 'The schedule fired at this moment already. Try again.', { reason: 'fired' });
      return fire({ scheduleId: row.id as ScheduleId, dueAt: now, workflow: row.workflow, inputEnc: row.input_enc, runAs: row.run_as as AccountId, managedBy: null });
    },

    async firings(actor, id, cursor) {
      await requireAdmin(actor, 'admin:schedules');
      await rowOf(id);
      let before: Date | undefined;
      if (cursor !== undefined) {
        before = new Date(typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString('utf8') : '');
        if (Number.isNaN(before.getTime())) invalid('cursor', 'The cursor is not valid.');
      }
      let query = store.db
        .selectFrom('schedule_firings')
        .select(['due_at', 'outcome', 'run_id', 'error_code'])
        .where('schedule_id', '=', id)
        .orderBy('due_at', 'desc')
        .limit(FIRINGS_PAGE + 1);
      if (before !== undefined) query = query.where('due_at', '<', before);
      const rows = await query.execute();
      const items: Firing[] = rows.slice(0, FIRINGS_PAGE).map((row) => ({
        dueAt: row.due_at.toISOString(),
        outcome: row.outcome,
        runId: (row.run_id as RunId | null) ?? null,
        errorCode: row.error_code,
      }));
      const last = items[items.length - 1];
      return rows.length > FIRINGS_PAGE && last !== undefined ? { items, next: Buffer.from(last.dueAt, 'utf8').toString('base64url') } : { items };
    },

    async workflows(actor) {
      await requireAdmin(actor, 'admin:schedules');
      return workflows
        .all()
        .filter((workflow) => workflow.managedBy === undefined)
        .map(({ name, description, version, inputSchema }) => ({ name, description, version, inputSchema }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
  };

  const managed: ManagedSchedules = {
    async put(module, input, tx) {
      const save = async (t: Transaction): Promise<ScheduleRow> => {
        const now = clock.now();
        const full = withDefaults(input);
        checkTimetable(full, now, true);
        const account = await t.selectFrom('accounts').select('status').where('id', '=', full.runAs).executeTakeFirst();
        if (account === undefined) invalid('runAs', `The account "${String(full.runAs)}" does not exist.`);
        // The record of an account that is not active stays paused, as a suspension leaves it.
        const enabled = account.status === 'active';
        const existing = await t.selectFrom('schedules').selectAll().where('name', '=', full.name).forUpdate().executeTakeFirst();
        if (existing !== undefined && existing.managed_by !== module) {
          throw new ZelkovaError('conflict', 'A different schedule uses this name.', { field: 'name', reason: 'name_in_use' });
        }
        const id = existing?.id ?? (ids('sch') as ScheduleId);
        const columns = await columnsOf(id as ScheduleId, { ...full, enabled }, now);
        // A put that keeps the timetable keeps next_due_at, so a due time that waits for the next tick still fires.
        if (existing !== undefined && existing.enabled === enabled && existing.cron === columns.cron && existing.timezone === columns.timezone) {
          columns.next_due_at = existing.next_due_at;
        }
        const paused = enabled ? null : 'account-suspended';
        if (existing !== undefined) {
          return t
            .updateTable('schedules')
            .set({ ...columns, paused_reason: paused, ...(enabled ? {} : { queued_due_at: null }), updated_by: full.runAs, updated_at: now })
            .where('id', '=', id)
            .returningAll()
            .executeTakeFirstOrThrow();
        }
        const inserted = await t
          .insertInto('schedules')
          .values({
            id,
            ...columns,
            paused_reason: paused,
            last_run_id: null,
            queued_due_at: null,
            managed_by: module,
            created_by: full.runAs,
            updated_by: full.runAs,
            created_at: now,
            updated_at: now,
          })
          .onConflict((conflict) => conflict.column('name').doNothing())
          .returningAll()
          .executeTakeFirst();
        // A different instance inserted the record at the same time, for example at its start. Replace that record.
        return inserted ?? save(t);
      };
      return toSchedule(tx !== undefined ? await save(tx) : await store.transaction(save));
    },

    async remove(module, name, tx) {
      await (tx ?? store.db).deleteFrom('schedules').where('name', '=', name).where('managed_by', '=', module).execute();
    },
  };

  return {
    admin,
    managed,

    async pauseSchedulesOf(accountId) {
      return store.transaction(async (tx) => {
        const rows = await tx
          .updateTable('schedules')
          .set({ enabled: false, paused_reason: 'account-suspended', next_due_at: null, queued_due_at: null, updated_at: clock.now() })
          .where('run_as', '=', accountId)
          .where('enabled', '=', true)
          .returning('id')
          .execute();
        for (const { id } of rows) {
          await audit(tx, accountId, 'schedule.pause', id, { reason: 'account-suspended', before: 'enabled', after: 'disabled' });
        }
        return rows.length;
      });
    },

    tick: () => enqueue(tickOnce),

    async idle() {
      await current;
      const activity = { ticks, started };
      ticks = 0;
      started = 0;
      return activity;
    },

    async close() {
      closed = true;
      timer?.cancel();
      timer = null;
      await current;
    },
  };
}
