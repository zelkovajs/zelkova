import { sql } from 'kysely';
import { z } from 'zod';

import { ZelkovaError, createIdGenerator, isValidName, noMetrics, parseDuration, standardOutput, systemClock, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Caller, Clock, ErrorCode, Metrics, ModelView, OutputLine, Permission } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { RunHooks } from '../runtime/index.js';
import type { ModelToolResult, ModelToolSet, ToolsModule } from '../tools/index.js';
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

import { modelAdapterKindOf } from './adapter.js';
import { USAGE_RETENTION_MONTHS, llmMigrations, llmRetention } from './migrations.js';
import type { ConfiguredModel } from './adapter.js';
import { resolveLlmSettings } from './settings.js';
import type { LlmSettings, LlmSettingsInput } from './settings.js';
import { LlmClient } from './types.js';
import type {
  ContentPart,
  GenerateRequest,
  GenerateResult,
  Message,
  ModelAdapter,
  ModelConfig,
  ModelRequest,
  ModelResponse,
  Usage,
} from './types.js';

/** The name of the store contribution of the LLM provider. */
export const LLM_MODULE = 'llm';

/** The errors that a turn retries in place, before the step sees them. */
export const RETRY_IN_PLACE: readonly ErrorCode[] = ['rate_limited', 'source_unavailable', 'timeout'];

/** The longest wait that `details.retryAfter` can ask for. */
export const RETRY_AFTER_MAX_MS = 60_000;

/** The first backoff of an in-place retry without `details.retryAfter`. It doubles at each retry. */
export const RETRY_BACKOFF_FIRST_MS = 1_000;

/** The permission of `admin.setAllowed` and of the routes `/v1/admin/models`. */
export const MODELS_PERMISSION = 'zelkova:models' as const;

/** The permission that a caller needs to use a model: `model:<name>`. */
export function modelPermission(name: string): Permission {
  return `model:${name}` as Permission;
}

/** The name of the stored secret that holds the key of a model: `model.<credentials>`. */
export function modelSecretName(credentials: string): string {
  return `model.${credentials}`;
}

/**
 * The store contribution of the LLM provider. Its migrations create `model_settings`,
 * `model_spend` and `model_calls`, and its retention targets clear the last two. Its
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
   *   `permission_denied` if the caller does not hold `model:<name>`. `invalid_input` for
   *   a request with tools or an unregistered model.
   */
  generate<S extends z.ZodTypeAny | undefined = undefined>(
    request: ChatRequest<S>,
  ): Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>>;
}

/**
 * What other modules use. `admin.setBudget` and `admin.usage` arrive in milestone 5.
 */
export interface LlmProvider {
  client(): LlmClient;
  /** For the chat session manager: no run, no tools and no saved turns. Checks 3 and 4 apply. */
  forChat(caller: Caller): ChatClient;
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
  /**
   * The run hooks of the runtime. The turns and the tool calls of a model call are
   * sub-steps of the run, and an approval of an action tool is a wait of the run.
   */
  hooks: RunHooks;
  /**
   * The tools module, for the tools that a model call offers. Without it, a model call
   * that offers tools fails with `internal`.
   */
  tools?: Pick<ToolsModule, 'forModel'>;
  /** The secret store, for the model keys. */
  secrets: Pick<SecretStore, 'use'>;
  /** The system store, for the `model_settings`, `model_calls` and `model_spend` tables. */
  store: Pick<SystemStore, 'db' | 'transaction'>;
  /** Access management, for check 4 and for the permission of `admin.setAllowed`. */
  access: Pick<AccessManagement, 'require' | 'scope'>;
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
 * Starts the LLM provider. It runs the startup checks of SPECS.md, section "LLM
 * provider", part "4. Behavior", and opens each model adapter with its key. A missing
 * key or a failed open marks the model unavailable, and startup continues.
 * @throws {ZelkovaError} with the code `invalid_input` if the models have a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export async function createLlm(options: LlmOptions): Promise<RunningLlm> {
  const settings = resolveLlmSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const out = options.out ?? standardOutput;
  const { hooks, secrets, logger, store, access } = options;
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
    } else if (replacing) {
      writeLine(out, 'llm', 'error', stage === 'secret'
        ? 'The new key of a model did not read. The model keeps its current adapter.'
        : 'A model adapter did not open with the new key. The model keeps its current adapter.', fields);
    } else {
      writeLine(out, 'llm', 'warn', stage === 'secret'
        ? 'The key of a model is missing. The model is unavailable.'
        : 'A model adapter did not open. The model is unavailable.', fields);
    }
  };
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
        onFailure: failure(name),
      });
      models.set(name, { name, kind: modelAdapterKindOf(configured.target)!, config, swap });
    }),
  );

  const secretChanged = async (secretName: string): Promise<void> => {
    await Promise.all(
      [...models.values()]
        .filter((model) => model.config.credentials !== undefined && modelSecretName(model.config.credentials) === secretName)
        .map((model) => model.swap.replace()),
    );
  };
  const unsubscribe = options.secretChanges?.onSecretChange((secretName) => {
    void secretChanged(secretName);
  });

  const client = new ProviderClient(async (name, request) => {
    // Check 1: at the workflow level, with a name that is new in the run.
    if (typeof name !== 'string' || name === '') throw new ZelkovaError('internal', 'A model call needs a name.');
    const current = hooks.current();
    if (current.step !== null) {
      throw new ZelkovaError('internal', `The model call "${name}" runs inside the step "${current.step}". Call generate from the workflow code.`, {
        call: name,
      });
    }
    // A step and a model call share the names of the run, so their saved results cannot collide.
    hooks.reserveStep(name);
    return generateWith(
      name,
      request,
      [],
      (modelName) => checkTurn(modelName, hooks.current().caller),
      (model, step, modelRequest) => hooks.subStep(step, () => {
        const current = hooks.current();
        return turn(model, name, step, modelRequest, {
          runId: current.runId,
          step,
          accountId: current.accountId,
          workflow: current.workflow,
          signal: current.signal,
          idempotencyKey: `${current.runId}:${current.step ?? step}`,
        });
      }),
    );
  });

  const forChat = (caller: Caller): ChatClient => ({
    generate: ((request: ChatRequest<z.ZodTypeAny | undefined>) => {
      if (typeof request !== 'object' || request === null) return Promise.reject(new ZelkovaError('invalid_input', 'A model call needs a request.'));
      if ((request as GenerateRequest<undefined>).tools !== undefined || (request as GenerateRequest<undefined>).approval !== undefined) {
        return Promise.reject(new ZelkovaError('invalid_input', 'A chat call offers no tools.', { field: 'tools' }));
      }
      const messages = request.messages ?? [];
      if (!Array.isArray(messages)) {
        return Promise.reject(new ZelkovaError('invalid_input', 'The field messages of a chat call must be a list.', { field: 'messages' }));
      }
      const chatId = newId('mcall');
      // A chat call has no run, so nothing aborts it. Access management needs a scope for each check.
      const signal = new AbortController().signal;
      return generateWith(
        'chat',
        request,
        messages,
        (modelName) => access.scope(() => checkTurn(modelName, caller)),
        (model, step, modelRequest) => turn(model, 'chat', step, modelRequest, {
          runId: null,
          step: null,
          accountId: caller.accountId,
          workflow: null,
          signal,
          idempotencyKey: `${chatId}:${step}`,
        }),
      );
    }) as ChatClient['generate'],
  });

  /**
   * The model call of a workflow or of a chat: check 2, the turns and the structured
   * output. `history` comes before the input. `check` runs checks 3 and 4 before each
   * turn, and `runTurn` runs one turn.
   */
  async function generateWith(
    name: string,
    request: GenerateRequest<z.ZodTypeAny | undefined>,
    history: readonly Message[],
    check: (modelName: string) => Promise<void>,
    runTurn: (model: ModelState, step: string, request: ModelRequest) => Promise<ModelResponse>,
  ): Promise<GenerateResult<unknown>> {
    if (typeof request !== 'object' || request === null) throw new ZelkovaError('invalid_input', 'A model call needs a request.');
    // Check 2, first part: the model is registered.
    const modelName = request.model ?? settings.defaultModel;
    const model = models.get(modelName);
    if (model === undefined) {
      throw new ZelkovaError('invalid_input', `The model "${modelName}" is not registered.`, { model: modelName });
    }
    // The tools module checks each name. A model call with an empty list offers no tools.
    const toolSet = offeredTools(request, modelName);
    if (typeof request.instructions !== 'string') {
      throw new ZelkovaError('invalid_input', 'A model call needs instructions as a string.', { model: modelName });
    }
    const maxTurns = positive('maxTurns', request.maxTurns ?? settings.defaultMaxTurns);
    const maxOutputTokens = positive('maxOutputTokens', request.maxOutputTokens ?? settings.defaultMaxOutputTokens);

    const capabilities = model.swap.current()?.capabilities;
    const schema = request.output;
    let jsonSchema: object | undefined;
    if (schema !== undefined) {
      try {
        jsonSchema = z.toJSONSchema(schema) as object;
      } catch {
        throw new ZelkovaError('invalid_input', 'The output schema of the model call has no JSON Schema form.', { model: modelName });
      }
    }
    const nativeSchema = jsonSchema !== undefined && capabilities?.structuredOutput === true;
    const system = jsonSchema !== undefined && !nativeSchema
      ? `${request.instructions}\n\nReply with only a JSON value that matches this JSON Schema, and no other text:\n${JSON.stringify(jsonSchema)}`
      : request.instructions;

    const messages: Message[] = [...structuredClone(history), { role: 'user', content: [{ type: 'text', text: inputText(request.input) }] }];
    const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
    let corrected = false;

    for (let k = 1; ; k += 1) {
      const step = `${name}/turn-${k}`;
      // Checks 3 and 4 run before each turn, also before a saved turn, so a change applies to the next turn.
      await check(modelName);
      // Check 7: an adapter without tool support cannot take tools. An unavailable model fails in the turn.
      if (toolSet !== undefined && model.swap.current()?.capabilities.tools === false) {
        throw new ZelkovaError('invalid_input', `The model "${modelName}" does not support tools.`, { model: modelName, reason: 'tools_not_supported' });
      }
      const modelRequest: ModelRequest = {
        system,
        messages: structuredClone(messages),
        ...(toolSet !== undefined ? { tools: toolSet.definitions.map((definition) => ({ ...definition })) } : {}),
        ...(nativeSchema ? { responseSchema: jsonSchema! } : {}),
        maxOutputTokens,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      };
      const response = await runTurn(model, step, modelRequest);
      addUsage(usage, response.usage, model.config.price);
      messages.push({ role: 'assistant', content: response.content });

      const toolCalls = response.content.filter((part) => part.type === 'tool_call');
      const text = textOf(response.content);
      if (toolCalls.length > 0) {
        // No turn reads the results of the last turn, so its tool calls do not run.
        if (k >= maxTurns) return finish(text, 'max_turns', k);
        const results: ContentPart[] = [];
        for (const [index, toolCall] of toolCalls.entries()) {
          results.push(await callTool(`${name}/tool-${k}-${index + 1}`, toolCall, toolSet));
        }
        messages.push({ role: 'tool', content: results });
        continue;
      }

      const stopReason = response.stopReason === 'max_tokens' ? 'max_tokens' : 'end';
      if (schema === undefined) return finish(text, stopReason, k);
      const parsed = parseOutput(schema, text);
      if (parsed.ok) return { ...finish(text, stopReason, k), output: parsed.value };
      if (corrected) {
        throw new ZelkovaError('non_retryable', `The model "${modelName}" did not return output that matches the schema.`, {
          reason: 'invalid_model_output',
          model: modelName,
          call: name,
        });
      }
      corrected = true;
      messages.push({
        role: 'user',
        content: [{
          type: 'text',
          text: `Your reply does not match the JSON Schema: ${parsed.problem}\nReply again with only a JSON value that matches the schema.`,
        }],
      });
    }

    function finish(text: string, stopReason: GenerateResult<unknown>['stopReason'], turns: number): GenerateResult<undefined> {
      // Without a schema the result has no `output` key, so a workflow can return the result as JSON.
      return { text, model: modelName, turns, stopReason, usage: { ...usage } } as GenerateResult<undefined>;
    }
  }

  /** The tool set of a model call, or `undefined` if the call offers no tools. */
  function offeredTools(request: GenerateRequest<z.ZodTypeAny | undefined>, modelName: string): ModelToolSet | undefined {
    if (request.tools === undefined) return undefined;
    if (!Array.isArray(request.tools) || !request.tools.every((tool) => typeof tool === 'string')) {
      throw new ZelkovaError('invalid_input', 'The field tools of a model call must be a list of tool names.', { model: modelName, field: 'tools' });
    }
    if (request.tools.length === 0) return undefined;
    if (options.tools === undefined) throw new ZelkovaError('internal', 'The LLM provider has no tools module.', { model: modelName });
    return options.tools.forModel(request.tools, request.approval !== undefined ? { approval: request.approval } : {});
  }

  /**
   * One tool call of the model: the check in the sub-step `<step>/check`, the approval
   * wait `<step>/approval` when the check asks for one, and the run in the sub-step
   * `<step>`. Each part saves its result, so a replay does not do the part again.
   * Returns the result of the call for the model.
   */
  async function callTool(
    step: string,
    toolCall: Extract<ContentPart, { type: 'tool_call' }>,
    toolSet: ModelToolSet | undefined,
  ): Promise<ContentPart> {
    const result = (outcome: ModelToolResult): ContentPart => ({ type: 'tool_result', callId: toolCall.id, ...toolResult(outcome) });
    // The model asks for a tool, but the call offers none.
    if (toolSet === undefined) {
      return result({ ok: false, error: { code: 'invalid_input', message: `The tool "${toolCall.name}" is not offered.` } });
    }
    const checked = await hooks.subStep(`${step}/check`, () => toolSet.check(toolCall.name, toolCall.input));
    if (!checked.ok) return result(checked);
    let approver: AccountId | undefined;
    if (checked.approval !== null) {
      // The wait is outside each step, so the run can stop until a person answers.
      const answer = await hooks.approval(`${step}/approval`, checked.approval.question, checked.approval.rule);
      if (!answer.approve) {
        const message = answer.note ?? `A person declined the call of the tool "${toolCall.name}".`;
        return result({ ok: false, error: { code: 'approval_refused', message } });
      }
      approver = answer.approver;
    }
    return result(await hooks.subStep(step, () => toolSet.run(toolCall.name, toolCall.input, approver !== undefined ? { approver } : {})));
  }

  /**
   * Check 3: an administrator allowed the model. Check 4: the caller holds `model:<name>`.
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
            : { tools: capabilities.tools, structuredOutput: capabilities.structuredOutput, contextTokens: capabilities.contextTokens },
          price: model.config.price ?? null,
        };
      });
  };

  const setAllowed = async (actor: Caller, modelName: string, allowed: boolean): Promise<void> => {
    if (actor?.via?.kind !== 'session') {
      throw new ZelkovaError('permission_denied', 'This action needs a caller that signed in with a session.', {
        reason: 'session_required',
      });
    }
    await access.scope(() => access.require(actor, [MODELS_PERMISSION], { attempt: 'admin:models' }));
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

  /**
   * One turn: for a workflow, the body of the sub-step `<name>/turn-<k>`. It calls the
   * adapter, with retries in place. It records the usage of each adapter call before the
   * sub-step saves the response. A replay of a saved turn does not run this body, so it
   * records nothing.
   */
  async function turn(model: ModelState, call: string, step: string, request: ModelRequest, scope: TurnScope): Promise<ModelResponse> {
    const { signal, idempotencyKey } = scope;
    const record = (usage: ModelResponse['usage'], costUsd: number, durationMs: number, errorCode: ErrorCode | null): Promise<void> =>
      recordUsage({
        runId: scope.runId,
        step: scope.step,
        accountId: scope.accountId,
        workflow: scope.workflow,
        model: model.name,
        usage,
        costUsd,
        durationMs,
        errorCode,
      });
    for (let attempt = 1; ; attempt += 1) {
      // Check 2, second part: the model is available. The error goes to the step, which retries it.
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
        await record({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, 0, durationMs, error.code);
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
      const cost = costOf(response.usage, model.config.price);
      // If the instance stops after this commit and before the sub-step saves the
      // response, the turn runs again and records again. The vendor got two calls.
      await record(response.usage, cost, durationMs, null);
      metrics.modelCalled(model.name, { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, costUsd: cost });
      logger.write({
        kind: 'model.call',
        name: model.name,
        accountId: scope.accountId as AccountId,
        outcome: 'ok',
        durationMs,
        usage: { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, costUsd: cost },
        meta: {
          call,
          step,
          attempt,
          stopReason: response.stopReason,
          cachedInputTokens: response.usage.cachedInputTokens ?? 0,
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
    usage: ModelResponse['usage'];
    costUsd: number;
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
          input_tokens: entry.usage.inputTokens,
          output_tokens: entry.usage.outputTokens,
          cached_input_tokens: entry.usage.cachedInputTokens ?? 0,
          cost_usd: entry.costUsd,
          duration_ms: Math.max(0, Math.round(entry.durationMs)),
          error_code: entry.errorCode,
          created_at: now,
          purge_after: purgeAfter,
        })
        .execute();
      if (entry.errorCode !== null) return;
      const totals = { cost_usd: entry.costUsd, input_tokens: entry.usage.inputTokens, output_tokens: entry.usage.outputTokens, updated_at: now, purge_after: purgeAfter };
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
    client: () => client,
    forChat,
    models: listModels,
    admin: { setAllowed },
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

type GenerateFn = (name: string, request: GenerateRequest<z.ZodTypeAny | undefined>) => Promise<GenerateResult<unknown>>;

class ProviderClient extends LlmClient {
  constructor(private readonly fn: GenerateFn) {
    super();
  }

  override generate<S extends z.ZodTypeAny | undefined = undefined>(
    name: string,
    request: GenerateRequest<S>,
  ): Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>> {
    return this.fn(name, request) as Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>>;
  }
}

function positive(field: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZelkovaError('invalid_input', `The field ${field} of a model call must be a whole number of 1 or more.`, { field });
  }
  return value;
}

/** A string goes to the model as it is. Other data goes as JSON. */
function inputText(input: unknown): string {
  if (typeof input === 'string') return input;
  const text = JSON.stringify(input);
  if (text === undefined) throw new ZelkovaError('invalid_input', 'The input of a model call is not JSON.');
  return text;
}

/** A value goes to the model as JSON. An error goes as `{ "error": { "code", "message" } }` with `isError: true`. */
function toolResult(outcome: ModelToolResult): { content: string; isError: boolean } {
  if (outcome.ok) return { content: JSON.stringify(outcome.value) ?? 'null', isError: false };
  return { content: JSON.stringify({ error: { code: outcome.error.code, message: outcome.error.message } }), isError: true };
}

function textOf(content: readonly ContentPart[]): string {
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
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
  usage: z.object({ inputTokens: tokens, outputTokens: tokens, cachedInputTokens: tokens.optional() }),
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

/** The cost in USD of the tokens. A model without a price costs 0. */
export function costOf(usage: ModelResponse['usage'], price: ModelConfig['price']): number {
  if (price === undefined) return 0;
  const cached = usage.cachedInputTokens ?? 0;
  const cost = usage.inputTokens * price.inputPerMTok
    + cached * (price.cachedInputPerMTok ?? price.inputPerMTok)
    + usage.outputTokens * price.outputPerMTok;
  return cost / 1_000_000;
}

function addUsage(sum: Usage, usage: ModelResponse['usage'], price: ModelConfig['price']): void {
  sum.inputTokens += usage.inputTokens;
  sum.outputTokens += usage.outputTokens;
  sum.cachedInputTokens += usage.cachedInputTokens ?? 0;
  sum.costUsd += costOf(usage, price);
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

/** Parses the final text as JSON and validates it with the schema. A code fence around the JSON is allowed. */
function parseOutput(schema: z.ZodTypeAny, text: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, problem: 'the reply is not valid JSON.' };
  }
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, problem: z.prettifyError(result.error) };
}
