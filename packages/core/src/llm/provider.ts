import { sql } from 'kysely';
import { z } from 'zod';

import { BUDGET_LIMIT_MAX, BUDGET_SCOPES, MODELS_PERMISSION, USAGE_GROUPS, ZelkovaError, createIdGenerator, isValidName, noMetrics, parseDuration, standardOutput, systemClock, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Budget, BudgetScope, Caller, Clock, ErrorCode, Metrics, ModelView, OutputLine, Permission, RestrictedContextRead, UsageRow } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import { openCredentialSwap } from '../store/index.js';
import type {
  CredentialFailureStage,
  CredentialLease,
  CredentialSwap,
  OpenSystemStore,
  SecretStore,
  StoreContribution,
  SystemStore,
} from '../store/index.js';

import { modelAdapterKindOf } from '@zelkovajs/adapter-kit/contracts';
import { USAGE_RETENTION_MONTHS, llmMigrations, llmRetention } from './migrations.js';
import type { ConfiguredModel } from '@zelkovajs/adapter-kit/contracts';
import { resolveLlmSettings } from './settings.js';
import type { LlmSettings, LlmSettingsInput } from './settings.js';
import type { GenerateRequest, GenerateResult } from './types.js';
import type { Message, ModelAdapter, ModelConfig, ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';

/** The name of the store contribution of the LLM provider. */
export const LLM_MODULE = 'llm';

/** The errors that a turn retries in place, before the step sees them. */
export const RETRY_IN_PLACE: readonly ErrorCode[] = ['rate_limited', 'source_unavailable', 'timeout'];

/** The longest wait that `details.retryAfter` can ask for. */
export const RETRY_AFTER_MAX_MS = 60_000;

// The console reads these values, so the core contracts hold them.
export { BUDGET_LIMIT_MAX, BUDGET_SCOPES, MODELS_PERMISSION, USAGE_GROUPS };

/**
 * The longest time that startup waits for the first open of a model adapter. A host that
 * gives no answer holds an open until the timeout of the adapter. Access management has
 * the same limit for a data or storage adapter (#695).
 */
const MODEL_OPEN_WAIT_MS = 5_000;

/** The first backoff of an in-place retry without `details.retryAfter`. It doubles at each retry. */
export const RETRY_BACKOFF_FIRST_MS = 1_000;

/** The permission that a caller needs to use a model: `model:<name>`. */
export function modelPermission(name: string): Permission {
  return `model:${name}` as Permission;
}

/** A month of the usage report: `YYYY-MM`. */
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The time range of a month of the usage report, in UTC.
 * @throws {ZelkovaError} `invalid_input` for a value that is not `YYYY-MM`, or for a month after the month of `now`.
 */
export function usageMonth(month: string, now: Date): { start: Date; end: Date } {
  if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
    throw new ZelkovaError('invalid_input', 'The month must be YYYY-MM.', { field: 'month' });
  }
  if (month > now.toISOString().slice(0, 7)) {
    throw new ZelkovaError('invalid_input', `The month ${month} is after the current month.`, { field: 'month' });
  }
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7)) - 1;
  return { start: new Date(Date.UTC(year, index, 1)), end: new Date(Date.UTC(year, index + 1, 1)) };
}

/** The name of the stored secret that holds the key of a model: `model.<credentials>`. */
export function modelSecretName(credentials: string): string {
  return `model.${credentials}`;
}

/**
 * The store contribution of the LLM provider. Its migrations create `model_settings`,
 * `model_budgets`, `model_spend` and `model_calls`, and its retention targets clear the last two. Its
 * `secretReferences` names the key of each model, so the store refuses to delete a key
 * that a model uses. The store opens before the provider starts, so the application
 * calls this function with the models of the application module.
 */
export function llmContribution(models: Readonly<Record<string, ConfiguredModel>>): StoreContribution {
  return {
    module: LLM_MODULE,
    migrations: llmMigrations,
    retention: llmRetention,
    secretReferences() {
      const references: Record<string, string[]> = {};
      for (const [name, model] of Object.entries(models)) {
        const credentials = model?.config?.credentials;
        if (typeof credentials !== 'string') continue;
        (references[modelSecretName(credentials)] ??= []).push(`model:${name}`);
      }
      return references;
    },
  };
}

/** The request of a chat call: no tools and no approval. `messages` is the conversation before `input`. */
export type ChatRequest<S extends z.ZodTypeAny | undefined = undefined> = Omit<GenerateRequest<S>, 'tools' | 'approval'> & { messages?: Message[] };

/** The model client of the chat session manager. It is not part of a run. */
export interface ChatClient {
  /**
   * Runs one model call for the caller. The call saves no turns, so a call that stops keeps nothing.
   * @throws {ZelkovaError} `model_not_allowed` if an administrator has not allowed the model.
   *   `permission_denied` if the caller does not hold `model:<name>`. `budget_exceeded`
   *   if the budget of the account is spent. `invalid_input` for a request with tools or
   *   an unregistered model.
   */
  generate<S extends z.ZodTypeAny | undefined = undefined>(
    request: ChatRequest<S>,
  ): Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>>;
}

/** One model turn: what `LlmProvider.turn` takes. */
export interface TurnInput {
  /** A registered model name. */
  model: string;
  /** The name of the model call, for the `model.call` log entry. */
  call: string;
  /** The name of the turn, `<call>/turn-<k>`. */
  step: string;
  request: ModelRequest;
  /** The caller of the turn, for the check of `model:<name>`. */
  caller: Caller;
  /** The run of the turn, or `null` for a chat call. A chat call saves nothing. */
  run: {
    id: string;
    workflow: string;
    /**
     * Runs `send` in the sub-step of the turn, which saves the response. A replay of a
     * saved turn does not call `send`. `send` takes the abort signal of the sub-step.
     */
    save(send: (signal: AbortSignal) => Promise<ModelResponse>): Promise<ModelResponse>;
    /**
     * `RunHooks.restriction`: the current `runs.restricted_models` and `runs.restricted_contexts`
     * of the run, for the check of the restricted models. `null` before a restricted read.
     */
    restriction(): Promise<{ models: readonly string[]; contexts: readonly RestrictedContextRead[] } | null>;
  } | null;
}

/** What other modules use. */
export interface LlmProvider {
  /** The defaults of a model call, from the `llm` settings. */
  readonly defaults: { model: string; maxTurns: number; maxOutputTokens: number };
  /**
   * The facts of a registered model that the tool loop needs, or `undefined` for a name
   * that is not registered. `structuredOutput` comes from the current adapter.
   */
  modelOf(name: string): { structuredOutput: boolean; price: ModelConfig['price']; fallbackPrices: ModelConfig['fallbackPrices'] } | undefined;
  /**
   * Sends one model turn. Before each turn, also before a saved turn, it checks that an
   * administrator allowed the model, that the caller holds `model:<name>` and that the
   * adapter supports the tools of the request. Only before an adapter call, not before a
   * saved turn, it checks the restricted models of the run and the budgets.
   * Then it calls the adapter, with the timeout and the retries in place, and it
   * records the usage of each adapter call. The runtime group runs the tool loop around it.
   * @throws {ZelkovaError} `invalid_input` for a model that is not registered, or for tools
   *   that the adapter does not support. `model_not_allowed` and `permission_denied` from
   *   the checks of the allowed setting, of `model:<name>` and of the restricted models.
   *   `budget_exceeded` from the check of the budgets. `source_unavailable` if the
   *   model is unavailable.
   */
  turn(input: TurnInput): Promise<ModelResponse>;
  /** Each registered model with its settings, in name order. For `/v1/admin/models` and the console. */
  models(): Promise<ModelView[]>;
  admin: {
    /**
     * Allows or disallows a model. The change applies to the next turn of each run.
     * @throws {ZelkovaError} `permission_denied` with `details.reason = 'session_required'`
     *   if the actor did not sign in with a session, or with `details.missing` without
     *   `zelkova:models`. `not_found` for a model that is not registered.
     */
    setAllowed(actor: Caller, model: string, allowed: boolean): Promise<void>;
    /**
     * Sets the budget of a scope and a target, or removes it when `limitUsd` is `null`.
     * A removal of a budget that does not exist changes nothing and writes no entry.
     * @throws {ZelkovaError} the `permission_denied` errors of `setAllowed`. `invalid_input`
     *   for an unknown scope or a limit outside 0 to 9,999,999,999.99 or with more than two
     *   decimals. `not_found`, for a set, for an unknown account or workflow.
     */
    setBudget(actor: Caller, budget: { scope: BudgetScope; target: string; limitUsd: number | null }): Promise<void>;
    /**
     * Each budget, ordered by scope and target.
     * @throws {ZelkovaError} the `permission_denied` errors of `setAllowed`.
     */
    budgets(actor: Caller): Promise<Budget[]>;
    /**
     * The usage of one calendar month in UTC, grouped, the highest cost first.
     * @throws {ZelkovaError} the `permission_denied` errors of `setAllowed`. `invalid_input`
     *   for a month that is not `YYYY-MM`, a month after the current month, or an unknown group.
     */
    usage(actor: Caller, query: { month: string; groupBy: 'account' | 'workflow' | 'model' }): Promise<UsageRow[]>;
  };
  store: StoreContribution;
}

/** An LLM provider that `createLlm` started. */
export interface RunningLlm extends LlmProvider {
  /** True if the adapter of the model opened. False for a model that is not registered. */
  available(model: string): boolean;
  /**
   * Reads the key of each model that uses the secret again, and swaps its adapter if
   * the key changed. The provider calls it for each `zelkova_secrets` notification.
   * Resolves when each swap ends.
   */
  secretChanged(name: string): Promise<void>;
  /** Closes each adapter that the provider opened. Used at shutdown. */
  close(): Promise<void>;
}

export interface LlmOptions {
  /** The `models` field of the application module: model name to configured adapter. */
  models: Readonly<Record<string, ConfiguredModel>>;
  /** The `llm` section of the configuration. */
  settings?: LlmSettingsInput;
  /** The secret store, for the model keys. */
  secrets: Pick<SecretStore, 'use'>;
  /** The system store, for the `model_settings`, `model_calls` and `model_spend` tables. */
  store: Pick<SystemStore, 'db' | 'transaction'>;
  /** Access management, for the check of `model:<name>` and for the permission of the admin methods. */
  access: Pick<AccessManagement, 'require' | 'scope'>;
  /** The name of each registered workflow. A budget of a workflow or of its runs must name one of them, or `*`. */
  workflows?: ReadonlySet<string>;
  /**
   * True to allow each registered model that has no `model_settings` row yet. `zelkova dev`
   * and the testing module set it. Otherwise a new model stays disallowed until an
   * administrator allows it.
   */
  allowNewModels?: boolean;
  /**
   * The source of the `zelkova_secrets` notifications. When a model key changes, the
   * provider opens a fresh adapter with the new key. Without it, a new key has an
   * effect only after a restart.
   */
  secretChanges?: Pick<OpenSystemStore, 'onSecretChange'>;
  /** The logger, for the `model.call` entries and the `admin` entries. */
  logger: Pick<Logger, 'write' | 'writeInTx'>;
  /** Receives the tokens and the cost of each model call. The default records nothing. */
  metrics?: Pick<Metrics, 'modelCalled'>;
  clock?: Clock;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
}

interface ModelState {
  name: string;
  kind: string;
  config: ModelConfig;
  /** The open adapter. A key change swaps it for a fresh adapter. */
  swap: CredentialSwap<ModelAdapter>;
}

/**
 * Checks the `models` field of the application module: each name is valid, each class
 * carries `@ModelAdapterKind`, and `llm.defaultModel` is registered.
 * Returns each problem. An empty list means that the models are valid.
 */
export function checkModels(models: Readonly<Record<string, ConfiguredModel>>, settings: Pick<LlmSettings, 'defaultModel'>): string[] {
  const problems: string[] = [];
  for (const [name, model] of Object.entries(models)) {
    if (!isValidName(name)) problems.push(`The model name "${name}" is not valid. Use ^[a-z][a-z0-9_-]{0,62}$.`);
    if (typeof model?.target !== 'function' || modelAdapterKindOf(model.target) === undefined) {
      problems.push(`The model "${name}" does not have a class that @ModelAdapterKind decorated.`);
    }
    const credentials = model?.config?.credentials;
    if (credentials !== undefined && (typeof credentials !== 'string' || credentials === '')) {
      problems.push(`The model "${name}" has credentials that are not a secret name.`);
    }
  }
  if (!Object.hasOwn(models, settings.defaultModel)) {
    problems.push(`The setting llm.defaultModel names "${settings.defaultModel}", which is not a registered model.`);
  }
  return problems;
}

/**
 * Starts the LLM provider. It runs the startup checks of the LLM provider, and opens each
 * model adapter with its key. A missing key or a failed open marks the model unavailable,
 * and startup continues. Startup waits at most `MODEL_OPEN_WAIT_MS` for the opens. A
 * model whose open has not ended then is unavailable until the open ends. After a failed
 * open, the provider tries the open again, with the backoff of `retryDelayMs`. @throws
 * {ZelkovaError} with the code `invalid_input` if the models have a problem.
 * `details.problems` lists each problem. The instance then does not start.
 */
export async function createLlm(options: LlmOptions): Promise<RunningLlm> {
  const settings = resolveLlmSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const out = options.out ?? standardOutput;
  const { secrets, logger, store, access } = options;
  const metrics = options.metrics ?? noMetrics;
  const newId = createIdGenerator(clock);

  const problems = checkModels(options.models, settings);
  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The models have problems:\n- ${problems.join('\n- ')}`, { problems });
  }

  // A registered model without a row gets one. A new model stays disallowed until an
  // administrator allows it, except in `zelkova dev` and in the testing module.
  const names = Object.keys(options.models);
  if (names.length > 0) {
    await store.db
      .insertInto('model_settings')
      .values(names.map((name) => ({ name, allowed: options.allowNewModels === true })))
      .onConflict((conflict) => conflict.column('name').doNothing())
      .execute();
  }

  const models = new Map<string, ModelState>();
  // The last failed key read or open of each model, for `models()`.
  const lastErrors = new Map<string, { code: ErrorCode; at: string }>();
  const failure = (name: string) => (stage: CredentialFailureStage, error: unknown, replacing: boolean): void => {
    // The message can hold the key or a vendor reply, so only the code goes out.
    const fields = { model: name, error: toZelkovaError(error).code };
    if (stage !== 'close') lastErrors.set(name, { code: fields.error, at: clock.now().toISOString() });
    if (stage === 'close') {
      writeLine(out, 'llm', 'warn', 'An old model adapter did not close.', fields);
    } else if (replacing && models.get(name)?.swap.available === true) {
      writeLine(out, 'llm', 'error', stage === 'secret'
        ? 'The new key of a model did not read. The model keeps its current adapter.'
        : 'A model adapter did not open with the new key. The model keeps its current adapter.', fields);
    } else {
      writeLine(out, 'llm', 'warn', stage === 'secret'
        ? 'The key of a model is missing. The model is unavailable.'
        : 'A model adapter did not open. The model is unavailable.', fields);
    }
  };
  const secretChanged = async (secretName: string): Promise<void> => {
    await Promise.all(
      [...models.values()]
        .filter((model) => model.config.credentials !== undefined && modelSecretName(model.config.credentials) === secretName)
        .map((model) => model.swap.replace()),
    );
  };
  // The subscription starts before the opens, so it loses no change. Access management does the same.
  const changedAtStartup = new Set<string>();
  let opened = false;
  const unsubscribe = options.secretChanges?.onSecretChange((secretName) => {
    if (opened) void secretChanged(secretName);
    else changedAtStartup.add(secretName);
  });
  await Promise.all(
    Object.entries(options.models).map(async ([name, configured]) => {
      const config: ModelConfig = configured.config ?? {};
      const credentials = config.credentials;
      const swap = await openCredentialSwap<ModelAdapter>({
        secret: credentials === undefined ? undefined : modelSecretName(credentials),
        secrets,
        create: () => new configured.target(config),
        drainTimeoutMs: settings.credentialDrainTimeoutMs,
        clock,
        firstOpenWaitMs: MODEL_OPEN_WAIT_MS,
        // A host can come back after a failed open, so the provider tries the open again (#705).
        openRetryDelayMs: (failures) => retryDelayMs(failures, undefined),
        onFailure: failure(name),
      });
      // An open that still runs after the wait gives no failure line, so this line tells the operator.
      if (!swap.available && !lastErrors.has(name)) {
        writeLine(out, 'llm', 'warn', `A model adapter did not open in ${MODEL_OPEN_WAIT_MS / 1000} seconds. The model is unavailable until the open ends.`, {
          model: name,
        });
      }
      models.set(name, { name, kind: modelAdapterKindOf(configured.target)!, config, swap });
    }),
  );

  // A key change can arrive while the adapters open. Each such model reads its key again (#700).
  opened = true;
  for (const secretName of changedAtStartup) void secretChanged(secretName);

  const sendTurn = async (input: TurnInput): Promise<ModelResponse> => {
    const model = models.get(input.model);
    if (model === undefined) {
      throw new ZelkovaError('invalid_input', `The model "${input.model}" is not registered.`, { model: input.model });
    }
    // The checks of the allowed setting and of `model:<name>` run before each turn, also before a
    // saved turn, so a change applies to the next turn.
    // A chat call has no run, and access management needs a scope for each check.
    if (input.run === null) await access.scope(() => checkTurn(input.model, input.caller));
    else await checkTurn(input.model, input.caller);
    // An adapter without tool support cannot take tools. An unavailable model fails in the turn.
    if (input.request.tools !== undefined && model.swap.current()?.capabilities.tools === false) {
      throw new ZelkovaError('invalid_input', `The model "${input.model}" does not support tools.`, { model: input.model, reason: 'tools_not_supported' });
    }
    // An adapter from before the images has no `images`, and possibly drops the part without an error.
    const capabilities = model.swap.current()?.capabilities;
    if (capabilities !== undefined && capabilities.images !== true && input.request.messages.some(({ content }) => content.some((part) => part.type === 'image'))) {
      throw new ZelkovaError('invalid_input', `The model "${input.model}" does not support images.`, { model: input.model, reason: 'images_not_supported' });
    }
    const { run } = input;
    if (run === null) {
      await checkBudgets(model, input.caller.accountId, null);
      // A chat call has no run, so nothing aborts it.
      return turn(model, input.call, input.step, input.request, {
        runId: null,
        step: null,
        accountId: input.caller.accountId,
        workflow: null,
        signal: new AbortController().signal,
        idempotencyKey: `${newId('mcall')}:${input.step}`,
      });
    }
    return run.save(async (signal) => {
      // The check of the restricted models runs only before an adapter call. A saved turn
      // came before each later restriction, so its replay does not check it again.
      const restricted = await run.restriction();
      if (restricted !== null && !restricted.models.includes(input.model)) throw restrictedError(input.model, restricted);
      await checkBudgets(model, input.caller.accountId, run);
      return turn(model, input.call, input.step, input.request, {
        runId: run.id,
        step: input.step,
        accountId: input.caller.accountId,
        workflow: run.workflow,
        signal,
        idempotencyKey: `${run.id}:${input.step}`,
      });
    });
  };

  /**
   * Checks that an administrator allowed the model and that the caller holds `model:<name>`.
   * The run reads the row again before each turn, so a change applies at once.
   */
  async function checkTurn(modelName: string, caller: Caller): Promise<void> {
    const row = await store.db.selectFrom('model_settings').select('allowed').where('name', '=', modelName).executeTakeFirst();
    if (row?.allowed !== true) {
      throw new ZelkovaError('model_not_allowed', `An administrator has not allowed the model "${modelName}".`, {
        reason: 'not_allowed',
        model: modelName,
      });
    }
    await access.require(caller, [modelPermission(modelName)], { attempt: `model:${modelName}` });
  }

  /**
   * Checks that no budget that applies is spent. A workflow call checks the run, the
   * workflow for this month and the account for this month. A chat call checks only the
   * account. A specific target overrides `*`. A model without a price costs nothing, so
   * no budget limits it. Calls at the same moment can each pass and overshoot the limit.
   */
  async function checkBudgets(model: ModelState, accountId: string, run: { id: string; workflow: string } | null): Promise<void> {
    if (model.config.price === undefined) return;
    const period = clock.now().toISOString().slice(0, 7);
    // Each scope: the target of its budget, and the key of its `model_spend` row.
    const scopes = [
      ...(run !== null
        ? [
            { scope: 'run' as const, target: run.workflow, spend: run.id, period: '' },
            { scope: 'workflow' as const, target: run.workflow, spend: run.workflow, period },
          ]
        : []),
      { scope: 'account' as const, target: accountId, spend: accountId, period },
    ];
    const budgets = await store.db
      .selectFrom('model_budgets')
      .select(['scope', 'target', 'limit_usd'])
      .where((eb) => eb.or(scopes.map(({ scope, target }) => eb.and([eb('scope', '=', scope), eb('target', 'in', [target, '*'])]))))
      .execute();
    for (const { scope, target, spend, period: spendPeriod } of scopes) {
      const budget = budgets.find((b) => b.scope === scope && b.target === target) ?? budgets.find((b) => b.scope === scope && b.target === '*');
      if (budget === undefined) continue;
      const row = await store.db
        .selectFrom('model_spend')
        .select('cost_usd')
        .where('scope', '=', scope)
        .where('target', '=', spend)
        .where('period', '=', spendPeriod)
        .executeTakeFirst();
      const spentUsd = Number(row?.cost_usd ?? 0);
      const limitUsd = Number(budget.limit_usd);
      if (spentUsd >= limitUsd) {
        throw new ZelkovaError('budget_exceeded', `The ${scope} budget of ${limitUsd} USD is spent.`, {
          scope,
          target: budget.target,
          limitUsd,
          spentUsd,
        });
      }
    }
  }

  /**
   * The admin methods need a caller with a session and `zelkova:models`.
   * @throws {ZelkovaError} `permission_denied` with `details.reason = 'session_required'`, or with `details.missing`.
   */
  async function requireModelsAdmin(actor: Caller): Promise<void> {
    if (actor?.via?.kind !== 'session') {
      throw new ZelkovaError('permission_denied', 'This action needs a caller that signed in with a session.', {
        reason: 'session_required',
      });
    }
    await access.scope(() => access.require(actor, [MODELS_PERMISSION], { attempt: 'admin:models' }));
  }

  const listModels = async (): Promise<ModelView[]> => {
    const rows = await store.db.selectFrom('model_settings').select(['name', 'allowed']).execute();
    const allowed = new Map(rows.map((row) => [row.name, row.allowed]));
    return [...models.values()]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((model) => {
        const capabilities = model.swap.current()?.capabilities;
        return {
          name: model.name,
          kind: model.kind,
          allowed: allowed.get(model.name) === true,
          available: model.swap.available,
          lastErrorCode: lastErrors.get(model.name)?.code ?? null,
          lastErrorAt: lastErrors.get(model.name)?.at ?? null,
          capabilities: capabilities === undefined
            ? null
            : { tools: capabilities.tools, structuredOutput: capabilities.structuredOutput, contextTokens: capabilities.contextTokens, images: capabilities.images === true },
          price: model.config.price ?? null,
        };
      });
  };

  const setAllowed = async (actor: Caller, modelName: string, allowed: boolean): Promise<void> => {
    await requireModelsAdmin(actor);
    if (typeof allowed !== 'boolean') {
      throw new ZelkovaError('invalid_input', 'The field allowed must be true or false.', { field: 'allowed' });
    }
    if (typeof modelName !== 'string' || !models.has(modelName)) {
      throw new ZelkovaError('not_found', `The model "${String(modelName)}" is not registered.`, { model: modelName });
    }
    await store.transaction(async (tx) => {
      const before = await tx.selectFrom('model_settings').select('allowed').where('name', '=', modelName).forUpdate().executeTakeFirst();
      const now = clock.now();
      await tx
        .insertInto('model_settings')
        .values({ name: modelName, allowed, updated_by: actor.accountId, updated_at: now })
        .onConflict((conflict) => conflict.column('name').doUpdateSet({ allowed, updated_by: actor.accountId, updated_at: now }))
        .execute();
      await logger.writeInTx(tx, {
        kind: 'admin',
        accountId: actor.accountId,
        outcome: 'ok',
        meta: {
          action: 'model.set-allowed',
          target: modelName,
          before: before?.allowed === true ? 'allowed' : 'not_allowed',
          after: allowed ? 'allowed' : 'not_allowed',
        },
      });
    });
  };

  const setBudget = async (actor: Caller, budget: { scope: BudgetScope; target: string; limitUsd: number | null }): Promise<void> => {
    await requireModelsAdmin(actor);
    const { scope, target, limitUsd } = budget;
    if (!BUDGET_SCOPES.includes(scope)) {
      throw new ZelkovaError('invalid_input', 'The scope must be account, workflow or run.', { field: 'scope' });
    }
    if (typeof target !== 'string' || target === '') {
      throw new ZelkovaError('invalid_input', 'The target must be an account ID, a workflow name or *.', { field: 'target' });
    }
    if (limitUsd !== null && !validLimit(limitUsd)) {
      throw new ZelkovaError('invalid_input', `The limit must be from 0 to ${BUDGET_LIMIT_MAX}, with at most two decimals.`, { field: 'limitUsd' });
    }
    if (limitUsd !== null && target !== '*') {
      const known = scope === 'account'
        ? (await store.db.selectFrom('accounts').select('id').where('id', '=', target).executeTakeFirst()) !== undefined
        : options.workflows?.has(target) === true;
      if (!known) {
        throw new ZelkovaError('not_found', scope === 'account' ? `The account "${target}" does not exist.` : `The workflow "${target}" is not registered.`, {
          scope,
          target,
        });
      }
    }
    await store.transaction(async (tx) => {
      const before = await tx
        .selectFrom('model_budgets')
        .select('limit_usd')
        .where('scope', '=', scope)
        .where('target', '=', target)
        .forUpdate()
        .executeTakeFirst();
      const beforeMeta: Record<string, number> = before !== undefined ? { before: Number(before.limit_usd) } : {};
      if (limitUsd === null) {
        if (before === undefined) return;
        await tx.deleteFrom('model_budgets').where('scope', '=', scope).where('target', '=', target).execute();
        await logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'budget.remove', scope, target, ...beforeMeta },
        });
        return;
      }
      const now = clock.now();
      await tx
        .insertInto('model_budgets')
        .values({ scope, target, limit_usd: limitUsd, updated_by: actor.accountId, updated_at: now })
        .onConflict((conflict) => conflict.columns(['scope', 'target']).doUpdateSet({ limit_usd: limitUsd, updated_by: actor.accountId, updated_at: now }))
        .execute();
      await logger.writeInTx(tx, {
        kind: 'admin',
        accountId: actor.accountId,
        outcome: 'ok',
        meta: { action: 'budget.set', scope, target, ...beforeMeta, after: limitUsd },
      });
    });
  };

  const listBudgets = async (actor: Caller): Promise<Budget[]> => {
    await requireModelsAdmin(actor);
    const rows = await store.db.selectFrom('model_budgets').selectAll().orderBy('scope').orderBy('target').execute();
    return rows.map((row) => ({
      scope: row.scope,
      target: row.target,
      limitUsd: Number(row.limit_usd),
      updatedBy: row.updated_by as AccountId,
      updatedAt: row.updated_at.toISOString(),
    }));
  };

  const usage = async (actor: Caller, query: { month: string; groupBy: 'account' | 'workflow' | 'model' }): Promise<UsageRow[]> => {
    await requireModelsAdmin(actor);
    const { start, end } = usageMonth(query?.month, clock.now());
    const groupBy = query?.groupBy;
    if (!USAGE_GROUPS.includes(groupBy)) {
      throw new ZelkovaError('invalid_input', 'The group must be account, workflow or model.', { field: 'groupBy' });
    }
    const column = groupBy === 'account' ? 'account_id' : groupBy;
    const rows = await store.db
      .selectFrom('model_calls')
      .select([
        sql<string | null>`${sql.ref(column)}`.as('key'),
        sql<string>`sum(cost_usd)`.as('cost'),
        sql<string>`sum(input_tokens)`.as('input'),
        sql<string>`sum(output_tokens)`.as('output'),
        sql<string>`sum(cached_input_tokens)`.as('cached'),
        sql<string>`count(*)`.as('calls'),
        sql<string>`count(error_code)`.as('failed'),
      ])
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .groupBy(column)
      .execute();
    return rows
      .map((row) => ({
        key: row.key,
        costUsd: Number(row.cost),
        inputTokens: Number(row.input),
        outputTokens: Number(row.output),
        cachedInputTokens: Number(row.cached),
        calls: Number(row.calls),
        failedCalls: Number(row.failed),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || (a.key ?? '\uffff').localeCompare(b.key ?? '\uffff'));
  };

  /**
   * The adapter calls of one turn: for a workflow, the body of the sub-step `<name>/turn-<k>`. It calls the
   * adapter, with retries in place. It records the usage of each adapter call before the
   * sub-step saves the response. A replay of a saved turn does not run this body, so it
   * records nothing.
   */
  async function turn(model: ModelState, call: string, step: string, request: ModelRequest, scope: TurnScope): Promise<ModelResponse> {
    const { signal, idempotencyKey } = scope;
    const record = (cost: CallCost, servedBy: string | null, durationMs: number, errorCode: ErrorCode | null): Promise<void> =>
      recordUsage({
        runId: scope.runId,
        step: scope.step,
        accountId: scope.accountId,
        workflow: scope.workflow,
        model: model.name,
        cost,
        servedBy,
        durationMs,
        errorCode,
      });
    for (let attempt = 1; ; attempt += 1) {
      // The second part of the check of the model: the model is available. The error goes to the step, which retries it.
      // Each attempt takes the current adapter, so an attempt after a key change uses the new key.
      const lease = model.swap.acquire();
      if (lease === undefined) {
        throw new ZelkovaError('source_unavailable', `The model "${model.name}" is unavailable.`, { model: model.name });
      }
      const startedAt = clock.now().getTime();
      let response: ModelResponse;
      try {
        response = normalize(await callOnce(lease, request, signal, idempotencyKey));
      } catch (raw) {
        if (signal.aborted) throw raw;
        const error = toZelkovaError(raw);
        const durationMs = clock.now().getTime() - startedAt;
        const retry = RETRY_IN_PLACE.includes(error.code) && attempt < settings.retry.attempts;
        // A failed call gets a row too, with its error code. It has no tokens and no cost.
        await record({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, estimated: false }, null, durationMs, error.code);
        logger.write({
          kind: 'model.call',
          name: model.name,
          accountId: scope.accountId as AccountId,
          outcome: 'error',
          errorCode: error.code,
          durationMs,
          meta: { call, step, attempt, retry },
        });
        if (!retry) throw error;
        await clock.sleep(retryDelayMs(attempt, error.details), signal);
        continue;
      }
      const durationMs = clock.now().getTime() - startedAt;
      const cost = callCostOf(response.usage, model.config);
      const servedBy = response.usage.servedBy ?? null;
      // If the instance stops after this commit and before the sub-step saves the
      // response, the turn runs again and records again. The vendor got two calls.
      await record(cost, servedBy, durationMs, null);
      metrics.modelCalled(model.name, {
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        costUsd: cost.costUsd,
        ...(servedBy !== null ? { servedBy } : {}),
      });
      logger.write({
        kind: 'model.call',
        name: model.name,
        accountId: scope.accountId as AccountId,
        outcome: 'ok',
        durationMs,
        usage: { inputTokens: cost.inputTokens, outputTokens: cost.outputTokens, costUsd: cost.costUsd },
        meta: {
          call,
          step,
          attempt,
          stopReason: response.stopReason,
          cachedInputTokens: cost.cachedInputTokens,
          // Only a call that a fallback model answered has these keys (#752).
          ...(servedBy !== null ? { servedBy } : {}),
          ...(cost.estimated ? { costEstimated: true } : {}),
        },
      });
      return response;
    }
  }

  /**
   * Records one adapter call in one transaction: a `model_calls` row, and the cost and the
   * tokens on the `model_spend` rows. A workflow call adds to the run, the workflow for
   * this month and the account for this month. A chat call has no run, so it adds only to
   * the account. A failed call adds no spend.
   */
  async function recordUsage(entry: {
    runId: string | null;
    step: string | null;
    accountId: string;
    workflow: string | null;
    model: string;
    cost: CallCost;
    servedBy: string | null;
    durationMs: number;
    errorCode: ErrorCode | null;
  }): Promise<void> {
    const now = clock.now();
    const purgeAfter = usagePurgeAfter(now);
    const period = now.toISOString().slice(0, 7);
    await store.transaction(async (tx) => {
      await tx
        .insertInto('model_calls')
        .values({
          id: newId('mcall'),
          run_id: entry.runId,
          step: entry.step,
          account_id: entry.accountId,
          workflow: entry.workflow,
          purpose: entry.runId === null ? 'chat' : 'workflow',
          model: entry.model,
          input_tokens: entry.cost.inputTokens,
          output_tokens: entry.cost.outputTokens,
          cached_input_tokens: entry.cost.cachedInputTokens,
          cost_usd: entry.cost.costUsd,
          served_by: entry.servedBy,
          cost_estimated: entry.cost.estimated,
          duration_ms: Math.max(0, Math.round(entry.durationMs)),
          error_code: entry.errorCode,
          created_at: now,
          purge_after: purgeAfter,
        })
        .execute();
      if (entry.errorCode !== null) return;
      const totals = { cost_usd: entry.cost.costUsd, input_tokens: entry.cost.inputTokens, output_tokens: entry.cost.outputTokens, updated_at: now, purge_after: purgeAfter };
      await tx
        .insertInto('model_spend')
        .values([
          ...(entry.runId !== null ? [{ scope: 'run' as const, target: entry.runId, period: '', ...totals }] : []),
          ...(entry.workflow !== null ? [{ scope: 'workflow' as const, target: entry.workflow, period, ...totals }] : []),
          { scope: 'account' as const, target: entry.accountId, period, ...totals },
        ])
        .onConflict((conflict) =>
          conflict.columns(['scope', 'target', 'period']).doUpdateSet({
            cost_usd: sql`model_spend.cost_usd + excluded.cost_usd`,
            input_tokens: sql`model_spend.input_tokens + excluded.input_tokens`,
            output_tokens: sql`model_spend.output_tokens + excluded.output_tokens`,
            updated_at: sql`excluded.updated_at`,
            purge_after: sql`excluded.purge_after`,
          }),
        )
        .execute();
    });
  }

  /**
   * One adapter call, limited to `llm.callTimeout`. The call releases the lease when the
   * adapter call settles, also after a timeout, so an old adapter does not close under it.
   */
  async function callOnce(
    lease: CredentialLease<ModelAdapter>,
    request: ModelRequest,
    parent: AbortSignal,
    idempotencyKey: string,
  ): Promise<ModelResponse> {
    const controller = new AbortController();
    const timeoutMs = settings.callTimeoutMs;
    const onParentAbort = (): void => controller.abort(parent.reason);
    if (parent.aborted) onParentAbort();
    parent.addEventListener('abort', onParentAbort, { once: true });
    const timer = clock.setTimeout(() => {
      controller.abort(new ZelkovaError('timeout', `The model call took longer than ${timeoutMs} ms.`, { timeoutMs }));
    }, timeoutMs);
    try {
      const aborted = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      aborted.catch(() => {});
      let body: Promise<ModelResponse>;
      try {
        body = lease.instance.complete(request, { signal: controller.signal, idempotencyKey });
      } catch (error) {
        lease.release();
        throw error;
      }
      body.then(lease.release, lease.release);
      return await Promise.race([body, aborted]);
    } finally {
      timer.cancel();
      parent.removeEventListener('abort', onParentAbort);
    }
  }

  return {
    defaults: { model: settings.defaultModel, maxTurns: settings.defaultMaxTurns, maxOutputTokens: settings.defaultMaxOutputTokens },
    modelOf: (name) => {
      const model = models.get(name);
      if (model === undefined) return undefined;
      return { structuredOutput: model.swap.current()?.capabilities.structuredOutput === true, price: model.config.price, fallbackPrices: model.config.fallbackPrices };
    },
    turn: sendTurn,
    models: listModels,
    admin: { setAllowed, setBudget, budgets: listBudgets, usage },
    store: llmContribution(options.models),
    available: (name) => models.get(name)?.swap.available === true,
    secretChanged,
    async close() {
      unsubscribe?.();
      await Promise.allSettled([...models.values()].map((state) => state.swap.close()));
    },
  };
}

/** Where one turn records its usage, and the signal and the idempotency key of its adapter calls. */
interface TurnScope {
  runId: string | null;
  step: string | null;
  accountId: string;
  workflow: string | null;
  signal: AbortSignal;
  idempotencyKey: string;
}

const contentPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('tool_call'), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal('tool_result'), callId: z.string(), content: z.string(), isError: z.boolean() }),
  z.object({ type: z.literal('vendor'), vendor: z.string(), data: z.unknown() }),
]);

const tokens = z.number().int().nonnegative();

const modelResponse = z.object({
  content: z.array(contentPart),
  stopReason: z.enum(['end', 'tool_calls', 'max_tokens']),
  usage: z.object({
    inputTokens: tokens,
    outputTokens: tokens,
    cachedInputTokens: tokens.optional(),
    servedBy: z.string().min(1).optional(),
    attempts: z.array(z.object({
      model: z.string().optional(),
      fallback: z.boolean().optional(),
      inputTokens: tokens,
      outputTokens: tokens,
      cachedInputTokens: tokens.optional(),
    })).optional(),
  }),
});

/**
 * Checks the shape of an adapter response, and returns it as plain JSON. The sub-step
 * saves the response as JSON, so a value that JSON changes would fail the step.
 */
function normalize(response: unknown): ModelResponse {
  const parsed = modelResponse.safeParse(response);
  if (!parsed.success) throw new ZelkovaError('internal', 'The model adapter returned a response that is not a ModelResponse.');
  const text = JSON.stringify(parsed.data);
  return JSON.parse(text) as ModelResponse;
}

/**
 * The error of the check of the restricted models. The message names the restricted contexts that the run read and
 * the models that remain. A run from before `runs.restricted_contexts` has no contexts.
 */
export function restrictedError(model: string, { models, contexts }: { models: readonly string[]; contexts: readonly RestrictedContextRead[] }): ZelkovaError {
  const names = contexts.map((context) => context.name);
  const quoted = (list: readonly string[]) => list.map((name) => `"${name}"`).join(', ');
  let message = `The run read a restricted data context that does not approve the model "${model}".`;
  if (names.length > 0 && models.length > 0) {
    message = `The run read the restricted data contexts ${quoted(names)}. They approve only these models: ${quoted(models)}. They do not approve the model "${model}".`;
  } else if (names.length > 0) {
    const emptied = contexts.find((context) => context.models.length === 0);
    message =
      `The run read the restricted data contexts ${quoted(names)}. No model is approved for all of them, so the run can use no model.` +
      (emptied !== undefined ? ` The context "${emptied.name}" removed the last approved model.` : '');
  }
  return new ZelkovaError('model_not_allowed', message, { reason: 'restricted', model, allowedModels: [...models], contexts: names });
}

/**
 * The time after which the retention job deletes a usage record of `at`: 13 calendar
 * months later, in UTC. If the target month has no such day, the time goes to the last
 * day of that month. So January 31 goes to the last day of February, not to March.
 */
export function usagePurgeAfter(at: Date): Date {
  const month = at.getUTCMonth() + USAGE_RETENTION_MONTHS;
  const lastDay = new Date(Date.UTC(at.getUTCFullYear(), month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    at.getUTCFullYear(),
    month,
    Math.min(at.getUTCDate(), lastDay),
    at.getUTCHours(),
    at.getUTCMinutes(),
    at.getUTCSeconds(),
    at.getUTCMilliseconds(),
  ));
}

/** True for a limit from 0 to `BUDGET_LIMIT_MAX` with at most two decimals. */
function validLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= BUDGET_LIMIT_MAX && Math.round(value * 100) / 100 === value;
}

/** The cost in USD of the tokens. A model without a price costs 0. */
export function costOf(usage: Pick<ModelResponse['usage'], 'inputTokens' | 'outputTokens' | 'cachedInputTokens'>, price: ModelConfig['price']): number {
  if (price === undefined) return 0;
  const cached = usage.cachedInputTokens ?? 0;
  const cost = usage.inputTokens * price.inputPerMTok
    + cached * (price.cachedInputPerMTok ?? price.inputPerMTok)
    + usage.outputTokens * price.outputPerMTok;
  return cost / 1_000_000;
}

/** The tokens and the cost of one adapter call. `estimated` is true if a price was missing for a fallback model. */
export interface CallCost {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  estimated: boolean;
}

/**
 * The tokens and the cost of one adapter call (#752). If the usage has `attempts`, each
 * attempt counts. An attempt of the requested model has `price`. A fallback attempt has
 * the price of its model in `fallbackPrices`. Without that price, it has `price`, and the
 * cost is an estimate. A model without `price` costs 0, so `fallbackPrices` then has no effect.
 */
export function callCostOf(usage: ModelResponse['usage'], config: Pick<ModelConfig, 'price' | 'fallbackPrices'>): CallCost {
  const attempts = usage.attempts !== undefined && usage.attempts.length > 0 ? usage.attempts : [usage];
  const sum: CallCost = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, estimated: false };
  for (const attempt of attempts) {
    let price = config.price;
    // A model without a price costs 0, also for its fallback attempts. So no budget limits it.
    if (price !== undefined && 'fallback' in attempt && attempt.fallback === true) {
      const prices = config.fallbackPrices;
      const own = attempt.model !== undefined && prices !== undefined && Object.hasOwn(prices, attempt.model) ? prices[attempt.model] : undefined;
      if (own !== undefined) price = own;
      else sum.estimated = true;
    }
    sum.inputTokens += attempt.inputTokens;
    sum.outputTokens += attempt.outputTokens;
    sum.cachedInputTokens += attempt.cachedInputTokens ?? 0;
    sum.costUsd += costOf(attempt, price);
  }
  return sum;
}

/** The wait before in-place retry `attempt + 1`: `details.retryAfter`, at most 60 seconds, or a backoff from 1 second. */
export function retryDelayMs(attempt: number, details: Record<string, unknown> | undefined): number {
  const asked = details?.retryAfter;
  let ms: number | undefined;
  if (typeof asked === 'number' && Number.isFinite(asked) && asked >= 0) ms = asked;
  if (typeof asked === 'string') {
    try {
      ms = parseDuration(asked);
    } catch {
      ms = undefined;
    }
  }
  if (ms === undefined) ms = RETRY_BACKOFF_FIRST_MS * 2 ** (attempt - 1);
  return Math.min(ms, RETRY_AFTER_MAX_MS);
}
