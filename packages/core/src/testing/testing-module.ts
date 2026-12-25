import { randomBytes } from 'node:crypto';

import type { PGlite } from '@electric-sql/pglite';
import { sql } from 'kysely';

import { METADATA_SETTINGS, StartupError, Zelkova, ZelkovaModule, migrateApplication, moduleContributions } from '../index.js';
import type { ExecutorDeps, RunningModules, StartedApplication } from '../index.js';
import { ZelkovaError, createIdGenerator, isPermission, parseDuration, systemClock, timerMs, toZelkovaError } from '../contracts/index.js';
import type { AccountId, BudgetScope, Caller, Duration, LogEntry, LogKind, Permission, RequestId, RunId, Schedule, ScheduleInput, SectionView, WaitId } from '../contracts/index.js';
import type { RoleDefinition } from '../access/index.js';
import { contextOf, operationsOf } from '../data/index.js';
import type { ContextClass } from '../data/index.js';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';
import { LLM_SETTING_DEFAULTS } from '../llm/index.js';
import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { ConfiguredModel, ModelAdapter, ModelConfig, ModelRequest } from '@zelkovajs/adapter-kit/contracts';
import type {} from '../logger/index.js';
import { memoryExecutor, runHooks, workflowOptionsOf } from '../runtime/index.js';
import type { MemoryExecutor, RunStatus, RunView, WorkflowClass, WorkflowContext, WorkflowInstance } from '../runtime/index.js';
import { envMasterKeyProvider } from '../store/index.js';
import type { ModelToolSet, ToolDefinition } from '../tools/index.js';

import { TestClock } from './clock.js';
import { fakeFileContextOf, isFakeContext } from './fakes.js';
import type { FakeContext } from './fakes.js';
import { newPglite, pgliteConnection } from './pglite.js';

// The types in this file are the public interface of the testing module.
// `TestingModule.run` is an addition.

/** The input of `SchedulerAdmin.create`, with a test caller as the account of each run. */
export interface TestScheduleInput extends Omit<ScheduleInput, 'runAs'> {
  /**
   * The account of each run of the schedule. The default is the `caller` option, as for
   * `start`. A run of a schedule has the `via` kind `schedule`, so the `via` of the test
   * caller only chooses a person or a service account.
   */
  runAs?: TestCaller;
}

export interface TestCaller {
  /** The account gets exactly these permissions. */
  permissions: readonly Permission[];
  /** The default is 'session'. */
  via?: 'session' | 'grant' | 'adapter' | 'service-credentials';
  /** Give the same name again to act as the same account. */
  name?: string;
}

export interface TestingOptions {
  workflows: readonly WorkflowClass[];
  /** The tool registry: `fromOperation` tools and `@Tool` classes. */
  tools: readonly ToolDefinition[];
  /** Context name to a fake from `fakeContext` or `fakeFileContext`, or to a real `@DataContext` class. */
  contexts?: Record<string, FakeContext | ContextClass>;
  /** For real contexts over fake or test adapters. */
  adapters?: Record<string, ConfiguredAdapter>;
  /** One adapter takes the name `llm.defaultModel` and each name of a `model:<name>` permission of a workflow. */
  llm?: ModelAdapter | Record<string, ModelAdapter>;
  /** The price of each model name. A budget applies only to a model with a price. */
  prices?: Record<string, ModelConfig['price']>;
  /** When given, the real startup checks of the roles run. */
  roles?: Record<string, RoleDefinition>;
  /** The default caller of `start`. The default has every permission that the application declares. */
  caller?: TestCaller;
  /** Settings, as in `zelkova.config.ts`. */
  config?: Record<string, unknown>;
  /**
   * The longest real time that a drive waits with no progress of a run. Then the action
   * of the test fails, and the error names each run and step that made no progress.
   * The default is `'2s'`.
   */
  stallTimeout?: Duration;
}

export interface TestRun {
  readonly id: RunId;
  /** The status after the last step of the testing module. Nothing runs in the background, so it is always current. */
  readonly status: RunStatus;
  readonly result: unknown;
  /** The error of a failed run. The message is the stored message, also for `internal`. */
  readonly error: RunView['error'];
  /** The open wait of a waiting run, as the starter of the run sees it. `undefined` when the run does not wait. */
  readonly wait: RunView['wait'];
  /** The sections of the run in order, as the starter of the run sees them. Always current. */
  readonly sections: readonly SectionView[];
  /** `runs.restricted_models`: the models that the run may use after it read a restricted context, or `null` before such a read. Always current. */
  readonly restrictedModels: readonly string[] | null;
  /** `runs.restricted_contexts`: the restricted contexts that the run read, in order, each with the models after its read, or `null` before such a read. Always current. */
  readonly restrictedContexts: RunView['restrictedContexts'];
  /**
   * Answers the open wait of the run with `runs.answer`, then drives the runs. The
   * default caller is the starter of the run.
   * @throws {ZelkovaError} the error of `runs.answer`, for example `permission_denied`.
   */
  answer(value: unknown, options?: { as?: TestCaller }): Promise<void>;
  /**
   * Approves the open approval wait of the run, for example the approval of a model's
   * action call, then drives the runs. The default caller is the starter of the run.
   * @throws {ZelkovaError} `conflict` when the run has no open approval wait, or the
   *   error of `runs.answer`, for example `permission_denied` for a caller that the
   *   approval rule does not allow.
   */
  approve(options?: { as?: TestCaller }): Promise<void>;
  /**
   * Declines the open approval wait of the run, then drives the runs. A model receives
   * `approval_refused`, with the note as the message. The default caller is the starter.
   * @throws {ZelkovaError} the errors of `approve`.
   */
  decline(note?: string, options?: { as?: TestCaller }): Promise<void>;
  /**
   * Cancels the run with `runs.cancel`, then drives the runs. The default caller is the
   * starter of the run.
   * @throws {ZelkovaError} the error of `runs.cancel`, for example `permission_denied`.
   */
  cancel(options?: { as?: TestCaller }): Promise<void>;
  /** Acts as a crash of the instance that runs the run. The engine then recovers the run. A waiting run then waits again. */
  restart(): Promise<void>;
}

export interface TestingModule {
  start(workflow: string, input: unknown, options?: { as?: TestCaller; idempotencyKey?: string }): Promise<TestRun>;
  readonly clock: { now(): Date; advance(by: Duration): Promise<void> };
  /** How often the function of each step ran. */
  stepCalls(run?: TestRun): Array<{ step: string; calls: number }>;
  /**
   * Each tool call of `ctx.tools.call` and of a model, in order. `byModel` is true for a
   * call of a model. `outcome` is `ok` or the error code, for example `approval_refused`.
   * A model's call that waits for its approval is not in the list until a person answers.
   */
  toolCalls(run?: TestRun): Array<{ tool: string; input: unknown; byModel: boolean; outcome: string }>;
  modelCalls(run?: TestRun): Array<{ model: string; request: ModelRequest }>;
  logs(filter?: { kind?: LogKind[]; run?: TestRun }): Promise<LogEntry[]>;
  /** The test run of a run ID, for example of `ctx.runId` inside a step. */
  run(id: RunId): TestRun;
  readonly schedules: {
    /**
     * Creates a schedule with `SchedulerAdmin.create`, as an administrator of the test.
     * `clock.advance` then fires it. The `request` log entry of each run has the
     * `runId`, and its `meta` has `trigger: 'schedule'` and the `scheduleId`.
     * @throws {ZelkovaError} the error of `SchedulerAdmin.create`, for example
     *   `invalid_input`, or `permission_denied` when `runAs` may not start the workflow.
     */
    create(input: TestScheduleInput): Promise<Schedule>;
  };
  readonly budgets: {
    /**
     * Sets a model budget with `LlmProvider.admin.setBudget`, as the administrator of the
     * test that also creates each schedule. A `TestCaller` as `target` becomes its account
     * ID. `limitUsd: null` removes the budget.
     * @throws {ZelkovaError} the error of `setBudget`, for example `not_found` for a
     *   workflow that the test does not register. `not_found` when the test has no model.
     */
    set(budget: { scope: BudgetScope; target: string | TestCaller; limitUsd: number | null }): Promise<void>;
  };
  /** Stops the application, which abandons each unfinished run, and closes the database. */
  close(): Promise<void>;
}

/** The default of the `stallTimeout` option. It is shorter than the default test timeout of Vitest, 5 seconds. */
export const DEFAULT_STALL_TIMEOUT: Duration = '2s';

/** The settings that the testing module gives. The `config` option can change each one. */
const TESTING_CONFIG = {
  server: { publicUrl: 'http://localhost', port: 0 },
  runtime: { maxRunning: 100 },
  // A batch of one entry sends each entry to the database at once, so the buffer holds nothing.
  logs: { batchSize: 1, stdout: false },
  // `clock.advance` fires each tick, and a tick reads the database. A test advances by
  // hours or days, so a tick of one hour keeps a drive fast. A due time waits up to one
  // tick, so the grace for a missed due time is one tick too.
  scheduler: { tick: '1h', missedGrace: '1h' },
  // The retention job also runs on the test clock. Its default of 10 minutes gives 432 runs in a
  // `clock.advance('3d')`, and each run reads each table. One day keeps a drive fast.
  store: { retention: { interval: '1d' } },
};

/** The text that the testing module adds to the problem of missing decorator metadata. */
export const VITEST_METADATA_HINT =
  'Under Vitest, transform the tests with SWC: add the unplugin-swc plugin with decoratorMetadata to vitest.config.ts.';

interface Account {
  id: AccountId;
  kind: 'person' | 'service';
  permissions: ReadonlySet<Permission>;
}

/**
 * Starts a real Zelkova application in the test process, on a new embedded PostgreSQL
 * with every migration. The runs execute on the in-memory engine of decision 0001.
 */
export async function createTestingModule(options: TestingOptions): Promise<TestingModule> {
  const workflows = [...options.workflows];
  const stallMs = parseDuration(options.stallTimeout ?? DEFAULT_STALL_TIMEOUT);
  const { classes: contexts, adapters: fakeAdapters } = contextClasses(options.contexts ?? {}, options.adapters ?? {});
  const models = modelAdapters(options, workflows);
  const declared = declaredPermissions(workflows, contexts, Object.keys(models));

  // A role for each declared permission. A test caller gets the roles of its permissions.
  const userRoles = options.roles ?? {};
  const permissionRoles = new Map<Permission, string>();
  const roles: Record<string, RoleDefinition> = { ...userRoles };
  let n = 0;
  for (const permission of declared) {
    let name: string;
    do name = `test-permission-${(n += 1)}`;
    while (Object.hasOwn(roles, name));
    roles[name] = [permission];
    permissionRoles.set(permission, name);
  }

  // Each sleep of a run and each start or end of an execution changes the state of the drive.
  const changes = new Changes();
  const clock = new TestClock(Date.now(), () => changes.bump());
  const ids = createIdGenerator(clock);

  const steps: Array<{ runId: RunId; step: string }> = [];
  // The steps that run now, by run, with a count for each name. Each start, attempt and end of a step is progress.
  const activeSteps = new Map<RunId, Map<string, number>>();
  // The runs that made no progress in an earlier drive. A later drive does not wait for them.
  const stalled = new Set<RunId>();
  const progress: StepProgress = {
    begin(runId, step) {
      const active = activeSteps.get(runId) ?? new Map<string, number>();
      active.set(step, (active.get(step) ?? 0) + 1);
      activeSteps.set(runId, active);
      stalled.delete(runId);
      changes.bump();
    },
    attempt(runId) {
      stalled.delete(runId);
      changes.bump();
    },
    end(runId, step) {
      const active = activeSteps.get(runId);
      const count = (active?.get(step) ?? 1) - 1;
      if (count > 0) active!.set(step, count);
      else active?.delete(step);
      if (active?.size === 0) activeSteps.delete(runId);
      stalled.delete(runId);
      changes.bump();
    },
  };
  const tools: ToolRecord[] = [];
  // The model's tool call that waits for its approval, by run. A decline adds it to `tools`.
  const approvals = new Map<RunId, { tool: string; input: unknown }>();
  const modelCalls: Array<{ runId: RunId | undefined; model: string; request: ModelRequest }> = [];

  const configuredModels: Record<string, ConfiguredModel> = {};
  for (const [name, adapter] of Object.entries(models)) configuredModels[name] = recordingModel(name, adapter, modelCalls, options.prices?.[name]);

  const moduleOptions = {
    workflows,
    tools: options.tools,
    contexts,
    adapters: { ...options.adapters, ...fakeAdapters },
    models: configuredModels,
  };
  const config = withDefaults(options.config ?? {}, models);

  let memory: MemoryExecutor | undefined;
  const createOptions = (pg: PGlite) => ({
    cwd: process.cwd(),
    env: {},
    config,
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    // Process variables have no effect on the secrets of a test.
    secretStore: fakeSecretStore(),
    executor(deps: ExecutorDeps) {
      memory = memoryExecutor({
        instantiate: (workflow) => countSteps(deps.instantiate(workflow), steps, progress),
        tools: (runId) => recordTools(runId, deps.tools(runId), tools),
        // The jitter of each retry backoff is 0, so a test knows each backoff.
        random: () => 0.5,
        out: deps.out,
        // A run that waits outside a step does not end at `close`. Wait as long as a drive does.
        closeTimeoutMs: stallMs,
      });
      memory.watch(() => changes.bump());
      return memory.factory;
    },
    consoleRoot: null,
    host: '127.0.0.1',
    handleSignals: false,
    // The testing module allows each registered model, as `zelkova dev` does.
    allowNewModels: true,
    modelTools: (toolSet: ModelToolSet) => recordModelTools(toolSet, tools, approvals),
    clock,
    // The drive fires each timer of the test clock and then waits for the runs. A check
    // of the lock on the instance ID is not a step of a run, so it uses the system clock.
    instanceLockClock: systemClock,
    out: () => {},
  });

  // The real startup checks of the roles run on the roles of the test only.
  if (options.roles !== undefined) {
    const CheckModule = class {};
    ZelkovaModule({ ...moduleOptions, roles: userRoles })(CheckModule);
    await createApp(CheckModule, createOptions(new PGliteStub() as unknown as PGlite));
  }

  const AppModule = class TestingAppModule {};
  ZelkovaModule({ ...moduleOptions, roles })(AppModule);

  const pg = await newPglite();
  let app: StartedApplication;
  try {
    const made = createOptions(pg);
    app = await createApp(AppModule, made);
    await migrateApplication({
      config: app.config,
      access: { connection: made.connection, masterKeyProvider: made.masterKeyProvider, databaseUrl: null },
      contributions: moduleContributions({ databaseUrl: null }),
      env: {},
      clock,
      out: () => {},
    });
    await app.start();
  } catch (error) {
    await pg.close();
    throw error;
  }
  const modules = app.modules() as RunningModules;
  const engine = memory!;

  /**
   * Resolves when every run that executes waits in a sleep or at a wait, or when no run executes.
   * Rejects when the runs make no progress for `stallMs` of real time. A step that waits
   * on a promise outside Zelkova never ends, so without this limit the drive never ends.
   */
  const settle = async (): Promise<void> => {
    for (;;) {
      const version = changes.version;
      await new Promise<void>((resolve) => setImmediate(resolve));
      // A run at a wait executes, but it does nothing until an answer.
      const waiting = new Set(engine.receiving());
      const busy = engine.executing().filter((id) => !clock.sleeping(id) && !waiting.has(id) && !stalled.has(id));
      if (busy.length === 0) return;
      if (changes.version === version && !(await changes.next(stallMs))) {
        for (const id of busy) stalled.add(id);
        throw stallError(busy, activeSteps, stallMs);
      }
    }
  };

  /**
   * Drives the runs until each one waits, ends or needs time. A sleep of a run is a retry
   * backoff, so the clock moves past it. Each timer up to `target` fires, in time order,
   * and the runs move forward after each one.
   *
   * `clock.advance` does not settle before the first timer. A step can wait for its own
   * timeout, and only the clock ends such a step, so the drive of `start` waits for it.
   */
  const drive = async (target: number = clock.ms, settleFirst = true): Promise<void> => {
    // True after a tick of the scheduler that started no run. Then no run moved, so the drive needs no settle.
    let quiet = false;
    for (let first = true; ; first = false) {
      if ((settleFirst || !first) && !quiet) await settle();
      const limit = Math.max(target, clock.nextSleep() ?? Number.NEGATIVE_INFINITY);
      if (!clock.fireNext(limit)) break;
      // A timer can be a tick of the scheduler. The tick ends before the runs that it started move.
      const activity = await modules.scheduler.idle();
      quiet = activity.ticks > 0 && activity.started === 0;
    }
    clock.moveTo(target);
    await refresh();
  };

  const runs = new Map<RunId, TestRunState>();
  const refresh = async (): Promise<void> => {
    // A run that the test did not start, for example a run of a schedule, also gets a current state.
    for (const { id } of await modules.store.db.selectFrom('runs').select('id').execute()) testRun(id as RunId);
    for (const state of runs.values()) {
      const row = await modules.runtime.records.read(state.id);
      if (row === undefined) continue;
      state.status = row.status;
      state.restrictedModels = row.restricted_models;
      state.restrictedContexts = row.restricted_contexts;
      const starter = await starterOf(state, row.caller_account_id as AccountId);
      state.wait = row.status === 'waiting' ? (await modules.access.scope(() => modules.runtime.runs.get(starter, state.id))).wait : undefined;
      state.sections = await modules.access.scope(() => modules.runtime.runs.sections(starter, state.id));
      state.result = row.result_enc !== null ? await modules.runtime.records.result(row) : undefined;
      state.error =
        row.error_code !== null
          ? { code: row.error_code as NonNullable<RunView['error']>['code'], step: row.error_step, message: (await modules.runtime.records.errorMessage(row)) ?? '' }
          : undefined;
    }
  };

  const testRun = (id: RunId, starter?: Caller): TestRunState => {
    let state = runs.get(id);
    if (state === undefined) {
      state = new TestRunState(id, {
        restart: async () => {
          await engine.restart(id);
          await drive();
        },
        answer: (value, as) => answer(id, value, as),
        approval: async (value, as) => {
          const wait = runs.get(id)!.wait;
          if (wait === undefined || !isApprovalWait(wait)) {
            throw new ZelkovaError(
              'conflict',
              wait === undefined
                ? `The run ${id} has no open approval wait. Its status is "${runs.get(id)!.status}".`
                : `The run ${id} has no open approval wait. Its open wait "${wait.name}" does not take { approve: boolean }. Use answer.`,
              { runId: id, ...(wait !== undefined ? { wait: wait.name } : {}) },
            );
          }
          try {
            await answer(id, value, as);
          } catch (error) {
            if (!(error instanceof ZelkovaError) || error.code !== 'permission_denied') throw error;
            throw new ZelkovaError(
              'permission_denied',
              `The caller may not answer the approval "${wait.name}". Only a person who arrives through a session or a chat service adapter can approve, ` +
                'and the approval rule must allow that person: by default the starter of the run, or a holder of the permission in approval.from.',
              { ...error.details, wait: wait.name },
              { cause: error },
            );
          }
        },
        cancel: async (as) => {
          const caller = as !== undefined ? await callerOf(as) : await starterOf(runs.get(id)!);
          await modules.access.scope(() => modules.runtime.runs.cancel(caller, id));
          await drive();
        },
      });
      runs.set(id, state);
    }
    if (starter !== undefined && state.starter === undefined) state.starter = starter;
    return state;
  };

  /** Answers the open wait of the run as the caller, or as the starter, then drives the runs. */
  const answer = async (id: RunId, value: unknown, as: TestCaller | undefined): Promise<void> => {
    const run = runs.get(id)!;
    const caller = as !== undefined ? await callerOf(as) : await starterOf(run);
    await modules.access.scope(() => modules.runtime.runs.answer(caller, id, { waitId: run.wait?.id as WaitId, value }));
    // A decline of a model's call: the tool does not run, so the record of the call starts here.
    const pending = approvals.get(id);
    if (pending !== undefined && run.wait !== undefined && isApprovalWait(run.wait) && (value as { approve?: unknown }).approve === false) {
      approvals.delete(id);
      tools.push({ runId: id, ...pending, byModel: true, outcome: 'approval_refused' });
    }
    await drive();
  };

  /**
   * The caller that started the run. A run that `start` did not start, for example a run
   * of `TestingModule.run`, gets a session of the account that started it.
   */
  const starterOf = async (state: TestRunState, accountId?: AccountId): Promise<Caller> => {
    if (state.starter !== undefined) return state.starter;
    let account = accountId;
    if (account === undefined) {
      const row = await modules.runtime.records.read(state.id);
      if (row === undefined) throw new ZelkovaError('not_found', 'The run does not exist.', { runId: state.id });
      account = row.caller_account_id as AccountId;
    }
    const { kind } = await modules.store.db.selectFrom('accounts').select('kind').where('id', '=', account).executeTakeFirstOrThrow();
    return { accountId: account, accountKind: kind as 'person' | 'service', via: { kind: kind === 'service' ? 'service-credentials' : 'session' } };
  };

  // The accounts of the test callers, by name.
  const accounts = new Map<string, Account>();
  let callers = 0;
  const callerOf = async (testCaller: TestCaller): Promise<Caller> => {
    const via = testCaller.via ?? 'session';
    const kind = via === 'service-credentials' ? 'service' : 'person';
    const permissions = new Set(testCaller.permissions);
    for (const permission of permissions) {
      if (!isPermission(permission) || permission.startsWith('zelkova:')) {
        throw new ZelkovaError('invalid_input', `A test caller cannot hold "${permission}". Only the system roles grant zelkova: permissions.`);
      }
    }
    let account = testCaller.name !== undefined ? accounts.get(testCaller.name) : undefined;
    if (account !== undefined) {
      if (account.kind !== kind || !sameSet(account.permissions, permissions)) {
        throw new ZelkovaError('invalid_input', `The test caller "${testCaller.name}" exists with other permissions or another account kind.`);
      }
    } else {
      callers += 1;
      const id = ids('acc');
      const label = testCaller.name ?? `caller-${callers}`;
      await sql`insert into accounts (id, kind, display_name, email, service_name, status, system_role)
        values (${id}, ${kind}, ${label}, ${kind === 'person' ? `test-${callers}@example.test` : null},
                ${kind === 'service' ? `test-${callers}` : null}, 'active', 'member')`.execute(modules.store.db);
      for (const permission of permissions) {
        // A permission that nothing declares changes no check, so it needs no role.
        const role = permissionRoles.get(permission);
        if (role === undefined) continue;
        await sql`insert into role_assignments (account_id, role, assigned_by) values (${id}, ${role}, null)`.execute(modules.store.db);
      }
      account = { id, kind, permissions };
      if (testCaller.name !== undefined) accounts.set(testCaller.name, account);
    }
    const base = { accountId: account.id, accountKind: kind } as const;
    switch (via) {
      case 'session':
        return { ...base, via: { kind: 'session' } };
      case 'grant':
        return { ...base, via: { kind: 'grant', grantId: ids('grant'), clientName: 'Test client' } };
      case 'adapter':
        return { ...base, via: { kind: 'adapter', adapterId: ids('uad'), platformUserId: `test-user-${callers}` } };
      case 'service-credentials':
        return { ...base, via: { kind: 'service-credentials' } };
    }
  };
  const defaultCaller: TestCaller = options.caller ?? { permissions: declared, name: '$default' };

  // The administrator that creates each schedule and sets each budget. A test caller
  // cannot hold zelkova: permissions, so this account gets the system role admin.
  // The promise is kept, so two calls at the same time insert the account once.
  let scheduleAdmin: Promise<Caller> | undefined;
  const scheduleAdminOf = (): Promise<Caller> =>
    (scheduleAdmin ??= (async () => {
      const id = ids('acc');
      await sql`insert into accounts (id, kind, display_name, email, service_name, status, system_role)
        values (${id}, 'person', '$schedule-admin', 'schedule-admin@example.test', null, 'active', 'admin')`.execute(modules.store.db);
      return { accountId: id, accountKind: 'person', via: { kind: 'session' } } satisfies Caller;
    })());

  const of = <T extends { runId: RunId | undefined }>(list: T[], run: TestRun | undefined): T[] =>
    run === undefined ? list : list.filter((item) => item.runId === run.id);

  let closed = false;
  return {
    async start(workflow, input, startOptions = {}) {
      const caller = await callerOf(startOptions.as ?? defaultCaller);
      const { run } = await modules.access.scope(() =>
        modules.runtime.router.submit({
          requestId: ids('req') as RequestId,
          receivedAt: clock.now().toISOString(),
          trigger: 'api',
          caller,
          workflow,
          input,
          ...(startOptions.idempotencyKey !== undefined ? { idempotencyKey: startOptions.idempotencyKey } : {}),
        }),
      );
      const state = testRun(run.id, caller);
      await drive();
      return state;
    },

    clock: {
      now: () => clock.now(),
      advance: (by) => drive(clock.ms + parseDuration(by), false),
    },

    stepCalls(run) {
      const counts = new Map<string, number>();
      for (const { step } of of(steps, run)) counts.set(step, (counts.get(step) ?? 0) + 1);
      return [...counts].map(([step, calls]) => ({ step, calls }));
    },

    toolCalls(run) {
      return of(tools, run).map(({ tool, input, byModel, outcome }) => ({ tool, input, byModel, outcome }));
    },

    modelCalls(run) {
      return of(modelCalls, run).map(({ model, request }) => ({ model, request }));
    },

    async logs(filter = {}) {
      await modules.logger.flush();
      let query = modules.store.db.selectFrom('logs').selectAll().orderBy('id');
      if (filter.kind !== undefined) {
        if (filter.kind.length === 0) return [];
        query = query.where('kind', 'in', filter.kind);
      }
      if (filter.run !== undefined) query = query.where('run_id', '=', filter.run.id);
      const rows = await query.execute();
      return Promise.all(rows.map(async (row) => entryOf(row, modules)));
    },

    run(id) {
      return testRun(id);
    },

    schedules: {
      async create({ runAs, ...input }) {
        const account = await callerOf(runAs ?? defaultCaller);
        const actor = await scheduleAdminOf();
        return modules.access.scope(() => modules.scheduler.admin.create(actor, { ...input, runAs: account.accountId }));
      },
    },

    budgets: {
      async set({ target, ...budget }) {
        const llm = modules.llm;
        if (llm === null) throw new ZelkovaError('not_found', 'The test has no model, so it takes no budget. Give the option llm.');
        const account = typeof target === 'string' ? target : (await callerOf(target)).accountId;
        const actor = await scheduleAdminOf();
        await llm.admin.setBudget(actor, { ...budget, target: account });
      },
    },

    async close() {
      if (closed) return;
      closed = true;
      try {
        await app.stop();
      } finally {
        await pg.close();
      }
    },
  };
}

/** What the testing module does for the methods of a `TestRun`. */
interface TestRunActions {
  restart(): Promise<void>;
  answer(value: unknown, as: TestCaller | undefined): Promise<void>;
  /** Answers the open approval wait with the value. */
  approval(value: { approve: boolean; note?: string }, as: TestCaller | undefined): Promise<void>;
  cancel(as: TestCaller | undefined): Promise<void>;
}

class TestRunState implements TestRun {
  status: RunStatus = 'queued';
  result: unknown = undefined;
  error: RunView['error'] = undefined;
  wait: RunView['wait'] = undefined;
  sections: readonly SectionView[] = [];
  restrictedModels: readonly string[] | null = null;
  restrictedContexts: RunView['restrictedContexts'] = null;
  /** The caller that started the run, when `start` started it. */
  starter: Caller | undefined = undefined;

  constructor(
    readonly id: RunId,
    private readonly actions: TestRunActions,
  ) {}

  answer(value: unknown, options: { as?: TestCaller } = {}): Promise<void> {
    return this.actions.answer(value, options.as);
  }

  approve(options: { as?: TestCaller } = {}): Promise<void> {
    return this.actions.approval({ approve: true }, options.as);
  }

  decline(note?: string, options: { as?: TestCaller } = {}): Promise<void> {
    return this.actions.approval(note !== undefined ? { approve: false, note } : { approve: false }, options.as);
  }

  cancel(options: { as?: TestCaller } = {}): Promise<void> {
    return this.actions.cancel(options.as);
  }

  restart(): Promise<void> {
    return this.actions.restart();
  }
}

/** A version number and the waiters of its next change. */
class Changes {
  version = 0;
  readonly #waiters = new Set<() => void>();

  bump(): void {
    this.version += 1;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter();
  }

  /** Resolves true at the next change, or false after `ms` of real time with no change. */
  next(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const waiter = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      // A real timer: the test clock moves only when the testing module moves it.
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        resolve(false);
      }, timerMs(ms));
      this.#waiters.add(waiter);
    });
  }
}

/** Calls at the start and the end of each step, and at each call of a step function. */
interface StepProgress {
  begin(runId: RunId, step: string): void;
  attempt(runId: RunId): void;
  end(runId: RunId, step: string): void;
}

/** The error of a drive that made no progress. It names each run and the step that it waits in. */
function stallError(runIds: readonly RunId[], activeSteps: ReadonlyMap<RunId, ReadonlyMap<string, number>>, stallMs: number): ZelkovaError {
  const runs = runIds.map((runId) => ({ runId, steps: [...(activeSteps.get(runId)?.keys() ?? [])] }));
  const where = runs
    .map(({ runId, steps }) =>
      steps.length > 0 ? `the run ${runId} in the step ${steps.map((step) => `"${step}"`).join(', ')}` : `the run ${runId} outside a step`,
    )
    .join('; ');
  return new ZelkovaError(
    'internal',
    `The testing module stopped the drive: ${where} made no progress for ${stallMs} ms. ` +
      'The code possibly waits on a promise that Zelkova does not control, for example a real network call or a timer of the system. ' +
      'Replace that call with a fake. If the step waits for its own timeout, call clock.advance. ' +
      'To wait longer, set the stallTimeout option.',
    { runs },
  );
}

/** A database that the role check never opens: `Zelkova.create` only reads the options. */
class PGliteStub {}

/** `Zelkova.create`, with the hint for Vitest when decorator metadata is missing. `index.ts` does not export it. */
export async function createApp(appModule: object, options: Parameters<typeof Zelkova.create>[1]): Promise<StartedApplication> {
  try {
    return await Zelkova.create(appModule, options);
  } catch (error) {
    if (error instanceof StartupError && error.problems.some((p) => p.includes(METADATA_SETTINGS))) {
      throw new StartupError(
        error.step,
        error.problems.map((p) => (p.includes(METADATA_SETTINGS) ? `${p} ${VITEST_METADATA_HINT}` : p)),
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * The classes of the `contexts` option. Each key must be the name of its context. A
 * `fakeFileContext` takes its key as its name, and brings its in-memory storage adapter.
 */
function contextClasses(
  contexts: Record<string, FakeContext | ContextClass>,
  adapters: Record<string, ConfiguredAdapter>,
): { classes: ContextClass[]; adapters: Record<string, ConfiguredAdapter> } {
  const classes: ContextClass[] = [];
  const fakeAdapters: Record<string, ConfiguredAdapter> = {};
  for (const [name, target] of Object.entries(contexts)) {
    const bind = fakeFileContextOf(target);
    if (bind !== undefined) {
      const bound = bind(name);
      if (Object.hasOwn(adapters, bound.adapter)) {
        throw new ZelkovaError('invalid_input', `The fake file context "${name}" needs the adapter name "${bound.adapter}", which the adapters option uses.`);
      }
      classes.push(bound.context);
      fakeAdapters[bound.adapter] = bound.configured;
      continue;
    }
    const meta = typeof target === 'function' ? contextOf(target) : undefined;
    if (meta === undefined) {
      throw new ZelkovaError('invalid_input', `The context "${name}" is not a @DataContext class or a fakeContext.`);
    }
    if (meta.name !== name) {
      const kind = isFakeContext(target) ? 'The fake' : 'The class';
      throw new ZelkovaError('invalid_input', `${kind} under the key "${name}" is the context "${meta.name}". Use the context name as the key.`);
    }
    classes.push(target);
  }
  return { classes, adapters: fakeAdapters };
}

/** The model adapters by model name. */
function modelAdapters(options: TestingOptions, workflows: readonly WorkflowClass[]): Record<string, ModelAdapter> {
  const llm = options.llm;
  if (llm === undefined) return {};
  if (typeof (llm as ModelAdapter).complete === 'function') {
    const llmConfig = options.config?.['llm'] as { defaultModel?: unknown } | undefined;
    const names = new Set<string>([typeof llmConfig?.defaultModel === 'string' ? llmConfig.defaultModel : LLM_SETTING_DEFAULTS.defaultModel]);
    for (const workflow of workflows) {
      for (const permission of workflowOptionsOf(workflow)?.permissions ?? []) {
        if (permission.startsWith('model:')) names.add(permission.slice('model:'.length));
      }
    }
    return Object.fromEntries([...names].map((name) => [name, llm as ModelAdapter]));
  }
  return { ...(llm as Record<string, ModelAdapter>) };
}

/** The test settings, then the settings of the test. With one named model and no default, that model is the default. */
function withDefaults(config: Record<string, unknown>, models: Record<string, ModelAdapter>): Record<string, unknown> {
  const merged = merge(structuredClone(TESTING_CONFIG) as Record<string, unknown>, config);
  const names = Object.keys(models);
  const llm = (merged['llm'] ?? {}) as Record<string, unknown>;
  if (names.length > 0 && llm['defaultModel'] === undefined && !names.includes(LLM_SETTING_DEFAULTS.defaultModel)) {
    merged['llm'] = { ...llm, defaultModel: names[0] };
  }
  return merged;
}

function merge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (isObject(value) && isObject(current)) merge(current, value);
    else target[key] = value;
  }
  return target;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Each permission that a workflow (to start it or to answer its waits), an operation or a model declares. A tool declares the permissions of its operation. */
function declaredPermissions(workflows: readonly WorkflowClass[], contexts: readonly ContextClass[], models: readonly string[]): Permission[] {
  const declared = new Set<Permission>();
  for (const workflow of workflows) {
    const options = workflowOptionsOf(workflow);
    for (const p of options?.permissions ?? []) declared.add(p);
    for (const p of Array.isArray(options?.answerPermissions) ? options.answerPermissions : []) declared.add(p);
  }
  for (const context of contexts) {
    for (const operation of operationsOf(context as unknown as { prototype: object }).values()) {
      for (const p of Array.isArray(operation.permissions) ? operation.permissions : []) declared.add(p);
    }
  }
  for (const model of models) declared.add(`model:${model}`);
  return [...declared].filter((p) => typeof p === 'string' && isPermission(p) && !p.startsWith('zelkova:')).sort();
}

/** A configured model whose adapter records each request and then calls the given adapter. */
function recordingModel(
  name: string,
  adapter: ModelAdapter,
  calls: Array<{ runId: RunId | undefined; model: string; request: ModelRequest }>,
  price: ModelConfig['price'],
): ConfiguredModel {
  const recording: ModelAdapter = {
    get capabilities() {
      return adapter.capabilities;
    },
    open: (credential) => adapter.open(credential),
    close: () => adapter.close(),
    complete(request, ctx) {
      calls.push({ runId: currentRunId(), model: name, request: structuredClone(request) });
      return adapter.complete(request, ctx);
    },
  };
  const Target = class {
    constructor() {
      return recording;
    }
  };
  ModelAdapterKind({ kind: 'test' })(Target);
  return { target: Target as unknown as ConfiguredModel['target'], config: price !== undefined ? { price } : {} };
}

/** The workflow instance, with a `ctx.step` that counts each call of a step function. */
function countSteps(instance: WorkflowInstance, steps: Array<{ runId: RunId; step: string }>, progress: StepProgress): WorkflowInstance {
  return {
    run(input, ctx) {
      const counted = Object.create(ctx, {
        step: {
          value: async <T>(name: string, fn: () => Promise<T>, stepOptions?: Parameters<WorkflowContext['step']>[2]): Promise<T> => {
            // The step lasts from the call to the return of `ctx.step`. A body that a timeout
            // ended can stay pending, but the step then no longer waits for it.
            progress.begin(ctx.runId, name);
            try {
              return await ctx.step(
                name,
                () => {
                  steps.push({ runId: ctx.runId, step: name });
                  progress.attempt(ctx.runId);
                  return fn();
                },
                stepOptions,
              );
            } finally {
              progress.end(ctx.runId, name);
            }
          },
        },
      }) as WorkflowContext;
      return instance.run.call(instance, input, counted);
    },
  };
}

/** One entry of `toolCalls`, with the run of the call. */
interface ToolRecord {
  runId: RunId;
  tool: string;
  input: unknown;
  byModel: boolean;
  outcome: string;
}

/**
 * The tool set of a model call, which records each call and its outcome. A call that
 * waits for its approval goes into `approvals`. The run of the call, or a decline, then
 * records it.
 */
function recordModelTools(inner: ModelToolSet, calls: ToolRecord[], approvals: Map<RunId, { tool: string; input: unknown }>): ModelToolSet {
  return {
    definitions: inner.definitions,
    async check(name, input) {
      const checked = await inner.check(name, input);
      const runId = currentRunId();
      if (runId !== undefined) {
        // A refused check is the end of the call: the tool does not run.
        if (!checked.ok) calls.push({ runId, tool: name, input: structuredCloneOr(input), byModel: true, outcome: checked.error.code });
        else if (checked.approval !== null) approvals.set(runId, { tool: name, input: structuredCloneOr(input) });
      }
      return checked;
    },
    async run(name, input, options) {
      const runId = currentRunId();
      if (runId === undefined) return inner.run(name, input, options);
      approvals.delete(runId);
      const record: ToolRecord = { runId, tool: name, input: structuredCloneOr(input), byModel: true, outcome: 'ok' };
      calls.push(record);
      try {
        const outcome = await inner.run(name, input, options);
        if (!outcome.ok) record.outcome = outcome.error.code;
        return outcome;
      } catch (error) {
        record.outcome = toZelkovaError(error).code;
        throw error;
      }
    },
  };
}

/** True when the answer of the wait is `{ approve: boolean, note?: string }`, as for the approval of a model's action call. */
function isApprovalWait(wait: NonNullable<RunView['wait']>): boolean {
  const schema = wait.answerSchema as { properties?: { approve?: { type?: unknown } } };
  return schema.properties?.approve?.type === 'boolean';
}

/** `ctx.tools` of a run, which records each call and its outcome. */
function recordTools(
  runId: RunId,
  inner: { call(name: string, input: unknown): Promise<unknown> },
  calls: ToolRecord[],
): { call(name: string, input: unknown): Promise<unknown> } {
  return {
    async call(name, input) {
      const record = { runId, tool: name, input: structuredCloneOr(input), byModel: false, outcome: 'ok' };
      calls.push(record);
      try {
        return await inner.call(name, input);
      } catch (error) {
        record.outcome = toZelkovaError(error).code;
        throw error;
      }
    },
  };
}

function structuredCloneOr(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function currentRunId(): RunId | undefined {
  try {
    return runHooks.current().runId;
  } catch {
    return undefined;
  }
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}


async function entryOf(row: Record<string, unknown>, modules: RunningModules): Promise<LogEntry> {
  const entry: Record<string, unknown> = {
    id: row['id'],
    at: (row['at'] as Date).toISOString(),
    kind: row['kind'],
    outcome: row['outcome'],
  };
  const optional: Array<[string, string]> = [
    ['request_id', 'requestId'],
    ['run_id', 'runId'],
    ['workflow', 'workflow'],
    ['account_id', 'accountId'],
    ['name', 'name'],
    ['error_code', 'errorCode'],
    ['duration_ms', 'durationMs'],
    ['usage', 'usage'],
    ['meta', 'meta'],
  ];
  for (const [column, field] of optional) if (row[column] !== null && row[column] !== undefined) entry[field] = row[column];
  const data = row['data_enc'];
  if (data !== null && data !== undefined) {
    entry['data'] = await modules.store.crypto.decrypt(Buffer.from(data as Uint8Array), {
      table: 'logs',
      column: 'data_enc',
      rowId: row['id'] as string,
    });
  }
  return entry as unknown as LogEntry;
}
