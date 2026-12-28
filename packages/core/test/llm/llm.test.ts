import { afterEach, describe, expect, it } from 'vitest';

import { putSecret } from '../support/secrets.js';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { Clock, ModelCallUsage, RunId } from '../../src/contracts/index.js';
import { Workflow, runHooks } from '../../src/runtime/index.js';
import { runRetention } from '../../src/store/index.js';
import { chatClient, modelClient } from '../../src/tools/index.js';
import type { ModelClientOptions } from '../../src/tools/index.js';
import type { RunStatus, WorkflowContext, WorkflowDefinition, WorkflowInstance } from '../../src/runtime/index.js';

// These tests call `createLlm` with the secrets, the logger and the log lines of a
// runtime harness. `createTestingModule` calls `createLlm` itself and hides those
// parts. Its `TestClock` also moves past each sleep of a run, but these tests move
// the clock step by step. So the tests keep the harness and the clock of the runtime
// and logger tests. `@zelkovajs/testing` also depends on this package.
import { manualClock } from '../logger/support/clock.js';
import type { ManualClock } from '../logger/support/clock.js';
import { grantCaller, newHarness, request, sessionCaller } from '../runtime/support/harness.js';
import type { Harness, HarnessOptions } from '../runtime/support/harness.js';
import {
  LlmClient,
  RETRY_AFTER_MAX_MS,
  callCostOf,
  checkModels,
  costOf,
  createLlm,
  llmContribution,
  resolveLlmSettings,
  retryDelayMs,
  usagePurgeAfter,
} from '../../src/llm/index.js';
import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type { LlmOptions, LlmSettingsInput, RunningLlm } from '../../src/llm/index.js';
import type {
  AdapterCallContext,
  ConfigurableModel,
  ConfiguredModel,
  ModelConfig,
  ModelRequest,
  ModelResponse,
} from '@zelkovajs/adapter-kit/contracts';

/** One scripted reply: a response, an error, or a call that never ends. */
type ScriptedReply = { text: string; after?: Promise<void>; usage?: ModelResponse['usage'] } | { toolCall: string; vendor?: unknown } | { error: ZelkovaError } | 'hang';

interface ScriptedConfig extends ModelConfig {
  replies: ScriptedReply[];
  structuredOutput?: boolean;
  calls: Array<{ request: ModelRequest; at: number; key: string; credential?: string | null }>;
  clock?: Clock;
  opened?: Array<string | null>;
  /** The credential of each adapter that closed, in close order. */
  closed?: Array<string | null>;
  failOpen?: boolean;
  /** Runs at the start of each open. The open waits for its promise. */
  beforeOpen?: () => Promise<void>;
  /** True to report tool support. The default is false. */
  tools?: boolean;
}

/** A model adapter that returns its replies in order and records each call. */
@ModelAdapterKind({ kind: 'scripted' })
class ScriptedModel {
  declare static configure: ConfigurableModel<ScriptedConfig>['configure'];

  readonly capabilities;
  private credential: string | null = null;

  constructor(readonly config: ScriptedConfig) {
    this.capabilities = { tools: config.tools ?? false, structuredOutput: config.structuredOutput ?? false, contextTokens: 100_000 };
  }

  async open(credential: string | null): Promise<void> {
    await this.config.beforeOpen?.();
    if (this.config.failOpen === true) throw new Error('The vendor refused the key.');
    this.credential = credential;
    (this.config.opened ??= []).push(credential);
  }

  async close(): Promise<void> {
    (this.config.closed ??= []).push(this.credential);
  }

  async complete(request: ModelRequest, ctx: AdapterCallContext): Promise<ModelResponse> {
    this.config.calls.push({
      request: structuredClone(request),
      at: this.config.clock?.now().getTime() ?? Date.now(),
      key: ctx.idempotencyKey,
      credential: this.credential,
    });
    const reply = this.config.replies.shift();
    if (reply === undefined) throw new Error('The script has no more replies.');
    if (reply === 'hang') return new Promise(() => {});
    if ('error' in reply) throw reply.error;
    if ('after' in reply) await reply.after;
    const usage = ('usage' in reply ? reply.usage : undefined) ?? { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 100 };
    if ('toolCall' in reply) {
      const call = { type: 'tool_call' as const, id: 'call-1', name: reply.toolCall, input: {} };
      if (reply.vendor === undefined) return { content: [call], stopReason: 'tool_calls', usage };
      return { content: [{ type: 'vendor', vendor: 'scripted', data: reply.vendor }, call], stopReason: 'tool_calls', usage };
    }
    return { content: [{ type: 'text', text: reply.text }], stopReason: 'end', usage };
  }
}

/** A class that `@ModelAdapterKind` did not decorate. */
class PlainModel extends ScriptedModel {}

function scripted(replies: ScriptedReply[], extra: Partial<ScriptedConfig> = {}): ScriptedConfig {
  return { replies, calls: [], ...extra };
}

/** The body of the scripted workflow. Each test sets it. */
type Script = (input: { marker?: string }, ctx: WorkflowContext, llm: LlmClient) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({
  name: 'drafter',
  description: 'Runs the script of the test with a model.',
  input: z.object({ marker: z.string().optional() }),
  version: 1,
  permissions: ['reports:run'],
})
class Drafter {
  constructor(private readonly llm: LlmClient) {}

  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx, this.llm);
  }
}

let harness: Harness | undefined;
let llm: RunningLlm | undefined;

afterEach(async () => {
  await llm?.close();
  llm = undefined;
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

interface Start {
  models: Record<string, ConfiguredModel>;
  settings?: LlmSettingsInput;
  harness?: HarnessOptions;
  clock?: Clock;
  /** Stored secrets to put before the provider starts: name to value. */
  secrets?: Record<string, string>;
  metrics?: LlmOptions['metrics'];
  /** The `allowNewModels` of the provider. The default is `true`. */
  allowNewModels?: boolean;
  /** The models whose permission the role `reporter` of Alice grants. The default is each model. */
  granted?: readonly string[];
  /** Replaces the system store of the provider. It receives the store of the harness. */
  store?: (store: Harness['store']) => LlmOptions['store'];
  /** The tools module of the tool loop. */
  tools?: ModelClientOptions['tools'];
}

async function start(options: Start): Promise<{ h: Harness; llm: RunningLlm }> {
  const instantiate = (workflow: WorkflowDefinition): WorkflowInstance => {
    const Target = workflow.target as unknown as new (client: LlmClient) => WorkflowInstance;
    return new Target(modelClient({ llm: llm!, hooks: runHooks, ...(options.tools !== undefined ? { tools: options.tools } : {}) }));
  };
  const names = Object.keys(options.models);
  const granted = (options.granted ?? names).map((name) => `model:${name}` as const);
  const h = await newHarness({
    memory: { random: () => 0.5, instantiate },
    workflows: [Drafter],
    contributions: [llmContribution(options.models)],
    models: names,
    roles: { reporter: ['reports:run', ...granted] },
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...options.harness,
  });
  harness = h;
  for (const [name, value] of Object.entries(options.secrets ?? {})) await putSecret(h, name, value, h.carol);
  llm = await createLlm({
    models: options.models,
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
    secrets: h.store.secrets,
    secretChanges: h.store,
    store: options.store?.(h.store) ?? h.store,
    access: h.access,
    workflows: new Set(['drafter']),
    allowNewModels: options.allowNewModels ?? true,
    logger: h.logger,
    ...(options.metrics !== undefined ? { metrics: options.metrics } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    out: (line) => h.lines.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { h, llm };
}

async function submit(h: Harness, input: unknown = {}): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), 'drafter', input)));
  return run.id;
}

const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

async function status(h: Harness, id: RunId): Promise<RunStatus | undefined> {
  return (await h.runtime.records.read(id))?.status;
}

/** Waits in real time until the check is true. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function finished(h: Harness, id: RunId): Promise<void> {
  await waitUntil(async () => FINISHED.includes((await status(h, id))!));
}

/** Moves the manual clock forward in small parts until the run finishes. */
async function drive(h: Harness, clock: ManualClock, id: RunId, stepMs = 250): Promise<void> {
  for (let i = 0; i < 2_000; i += 1) {
    if (FINISHED.includes((await status(h, id))!)) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
    clock.advance(stepMs);
  }
  throw new Error('The run did not finish.');
}

async function view(h: Harness, id: RunId) {
  return h.access.scope(() => h.runtime.runs.get(sessionCaller(h.alice), id));
}

/** Runs the script, catches its error, and returns the code and the details of the error. */
function caught(fn: (ctx: WorkflowContext, llm: LlmClient) => Promise<unknown>): Script {
  return async (_input, ctx, client) => {
    try {
      return { ok: await fn(ctx, client) };
    } catch (error) {
      if (!(error instanceof ZelkovaError)) throw error;
      return { code: error.code, details: error.details ?? null };
    }
  };
}

interface LogRow {
  id: string;
  kind: string;
  name: string | null;
  outcome: string;
  error_code: string | null;
  meta: Record<string, unknown> | null;
  usage: Record<string, unknown> | null;
  data_enc: Uint8Array | null;
}

async function logRows(h: Harness, id: RunId, kind?: string): Promise<LogRow[]> {
  await h.logger.flush();
  const { rows } = await h.pg.query<LogRow>(
    `select * from logs where run_id = $1 ${kind !== undefined ? 'and kind = $2' : ''} order by id`,
    kind !== undefined ? [id, kind] : [id],
  );
  return rows;
}

interface UsageRow {
  id: string;
  run_id: string | null;
  step: string | null;
  account_id: string;
  workflow: string | null;
  purpose: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cost_usd: string;
  duration_ms: number;
  error_code: string | null;
  served_by: string | null;
  cost_estimated: boolean;
  created_at: Date;
  purge_after: Date;
}

interface SpendRow {
  scope: string;
  target: string;
  period: string;
  cost_usd: string;
  input_tokens: string;
  output_tokens: string;
}

/** The `model_calls` rows of a run, in creation order. */
async function usageRows(h: Harness, id: RunId): Promise<UsageRow[]> {
  const { rows } = await h.pg.query<UsageRow>('select * from model_calls where run_id = $1 order by id', [id]);
  return rows;
}

/** Each `model_spend` row, in scope and target order. */
async function spendRows(h: Harness): Promise<SpendRow[]> {
  const { rows } = await h.pg.query<SpendRow>(
    'select scope, target, period, cost_usd::text, input_tokens::text, output_tokens::text from model_spend order by scope, target',
  );
  return rows;
}

describe('LLM provider', () => {
  it('generates text in one saved turn, and returns the usage and the cost', async () => {
    const config = scripted([{ text: 'The draft.' }], { price: { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3 } });
    const calls: Array<[string, ModelCallUsage]> = [];
    const metrics = { modelCalled: (model: string, usage: ModelCallUsage) => calls.push([model, usage]) };
    const { h } = await start({ models: { default: ScriptedModel.configure(config) }, metrics });
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'Draft the report.', input: { month: '2026-10' } });

    const id = await submit(h);
    await finished(h, id);

    const cost = (1_000 * 3 + 100 * 0.3 + 500 * 15) / 1_000_000;
    // The metrics `zelkova.model.tokens` and `zelkova.model.cost_usd` receive the call.
    expect(calls).toEqual([['default', { inputTokens: 1_000, outputTokens: 500, costUsd: cost }]]);
    expect((await view(h, id)).result).toEqual({
      text: 'The draft.',
      model: 'default',
      turns: 1,
      stopReason: 'end',
      usage: { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 100, costUsd: cost },
    });
    expect(config.calls).toHaveLength(1);
    expect(config.calls[0]!.request).toEqual({
      system: 'Draft the report.',
      messages: [{ role: 'user', content: [{ type: 'text', text: '{"month":"2026-10"}' }] }],
      maxOutputTokens: 4_096,
    });
    expect(config.calls[0]!.key).toBe(`${id}:draft/turn-1`);
    expect(h.memory!.saved(id)!.steps.map((s) => s.name)).toContain('draft/turn-1#1');

    const [entry] = await logRows(h, id, 'model.call');
    expect(entry).toMatchObject({
      name: 'default',
      outcome: 'ok',
      meta: { call: 'draft', step: 'draft/turn-1', attempt: 1, stopReason: 'end', cachedInputTokens: 100 },
      usage: { inputTokens: 1_000, outputTokens: 500, costUsd: cost },
      data_enc: null,
    });
  });

  it('done means: a run that restarts after a saved turn does not call the adapter again for that turn', async () => {
    const config = scripted([{ text: 'First draft.' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    let entered = 0;
    script = async (_input, ctx, client) => {
      const draft = await client.generate('draft', { instructions: 'Draft.', input: 'October' });
      const after = await ctx.step('after', async () => {
        entered += 1;
        if (entered === 1) await new Promise(() => {}); // The first execution stops here, as at a crash.
        return 'saved';
      });
      return { text: draft.text, after };
    };

    const id = await submit(h);
    await waitUntil(() => entered === 1);
    await h.memory!.restart(id);
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({ text: 'First draft.', after: 'saved' });
    expect(config.calls).toHaveLength(1);
    expect(entered).toBe(2);
  });

  it('fails with non_retryable and reason invalid_model_output after exactly two turns', async () => {
    const config = scripted([{ text: 'not json' }, { text: '{"total": "many"}' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    const output = z.object({ total: z.number() });
    script = caught((_ctx, client) => client.generate('summary', { instructions: 'Sum the sales.', input: [1, 2], output }));

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({
      code: 'non_retryable',
      details: { reason: 'invalid_model_output', model: 'default', call: 'summary' },
    });
    expect(config.calls).toHaveLength(2);
    // The instructions ask for JSON, because the adapter has no structured output.
    expect(config.calls[0]!.request.system).toContain('JSON Schema');
    expect(config.calls[0]!.request.responseSchema).toBeUndefined();
    // The corrective turn shows the model its reply and what was wrong.
    const second = config.calls[1]!.request.messages;
    expect(second).toHaveLength(3);
    expect(second[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'not json' }] });
    expect(second[2]!.role).toBe('user');
    // The step names show two turns, each with one attempt.
    const steps = h.memory!.saved(id)!.steps.map((s) => s.name).filter((n) => n.startsWith('summary/'));
    expect(steps).toEqual(['summary/turn-1#1', 'summary/turn-2#1']);
  });

  it('a run fails with non_retryable when the workflow does not catch the error', async () => {
    const config = scripted([{ text: '[]' }, { text: '[]' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = (_input, _ctx, client) => client.generate('summary', { instructions: 'Sum.', input: 'x', output: z.object({ total: z.number() }) });

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).error?.code).toBe('non_retryable');
    expect(config.calls).toHaveLength(2);
  });

  it('accepts the output after one corrective turn, and sends the JSON Schema to an adapter with structured output', async () => {
    const config = scripted([{ text: '{"total": "x"}' }, { text: '```json\n{"total": 3}\n```' }], { structuredOutput: true });
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = (_input, _ctx, client) => client.generate('summary', { instructions: 'Sum.', input: [1, 2], output: z.object({ total: z.number() }) });

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).result).toMatchObject({ output: { total: 3 }, turns: 2, stopReason: 'end' });
    expect(config.calls[0]!.request.system).toBe('Sum.');
    expect(config.calls[0]!.request.responseSchema).toMatchObject({ type: 'object', required: ['total'] });
  });

  it('waits about 2 seconds for retryAfter, succeeds, and the step does not retry', async () => {
    const clock = manualClock();
    const config = scripted(
      [{ error: new ZelkovaError('rate_limited', 'Slow down.', { retryAfter: '2s' }) }, { text: 'The draft.' }],
      { clock },
    );
    const { h } = await start({ models: { default: ScriptedModel.configure(config) }, clock });
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' });

    const id = await submit(h);
    await drive(h, clock, id);

    expect((await view(h, id)).result).toMatchObject({ text: 'The draft.', turns: 1 });
    expect(config.calls).toHaveLength(2);
    expect(config.calls[1]!.at - config.calls[0]!.at).toBe(2_000);
    // One attempt of the turn's step, and it succeeded.
    const steps = (await logRows(h, id, 'step')).filter((row) => row.name === 'draft/turn-1');
    expect(steps.map((row) => [row.outcome, row.meta?.attempt])).toEqual([['ok', 1]]);
    const calls = await logRows(h, id, 'model.call');
    expect(calls.map((row) => [row.outcome, row.error_code, row.meta?.retry])).toEqual([
      ['error', 'rate_limited', true],
      ['ok', null, undefined],
    ]);
  });

  it('no prompt or response text appears in any log entry', async () => {
    const marker = 'MARKER-15-beef';
    const config = scripted([{ text: `${marker} response` }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = async (input, _ctx, client) => {
      const result = await client.generate('draft', { instructions: `${input.marker} instructions`, input: `${input.marker} input` });
      return result.text.length;
    };

    const id = await submit(h, { marker });
    await finished(h, id);
    expect(await status(h, id)).toBe('succeeded');

    const rows = await logRows(h, id);
    expect(rows.some((row) => row.kind === 'model.call')).toBe(true);
    for (const row of rows) {
      const { data_enc: data, ...plain } = row;
      expect(JSON.stringify(plain)).not.toContain(marker);
      if (data === null) continue;
      const value = await h.store.crypto.decrypt(Buffer.from(data), { table: 'logs', column: 'data_enc', rowId: row.id });
      expect(JSON.stringify(value)).not.toContain(marker);
    }
    expect(rows.filter((row) => row.kind === 'model.call').every((row) => row.data_enc === null)).toBe(true);
    // The usage records hold no prompt or response text either.
    const calls = await usageRows(h, id);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(marker);
  });

  it('refuses a call inside a step, a name used twice and an unregistered model', async () => {
    const config = scripted([{ text: 'one' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = async (_input, ctx, client) => {
      const inside = await caught(() => ctx.step('inner', async () => {
        try {
          await client.generate('nested', { instructions: 'x', input: 'x' });
          return null;
        } catch (error) {
          return (error as ZelkovaError).code;
        }
      }))({}, ctx, client);
      await client.generate('draft', { instructions: 'x', input: 'x' });
      const twice = await caught(() => client.generate('draft', { instructions: 'x', input: 'x' }))({}, ctx, client);
      const unknown = await caught(() => client.generate('other', { model: 'private', instructions: 'x', input: 'x' }))({}, ctx, client);
      return { inside, twice, unknown };
    };

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({
      inside: { ok: 'internal' },
      twice: { code: 'internal', details: { step: 'draft' } },
      unknown: { code: 'invalid_input', details: { model: 'private' } },
    });
    expect(config.calls).toHaveLength(1);
  });

  it('done means 1: refuses a model call with the name of a step of the run with internal', async () => {
    const config = scripted([{ text: 'one' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = async (_input, ctx, client) => {
      await ctx.step('draft', async () => 'saved');
      const afterStep = await caught(() => client.generate('draft', { instructions: 'x', input: 'x' }))({}, ctx, client);
      await client.generate('review', { instructions: 'x', input: 'x' });
      const stepAfterCall = await caught(() => ctx.step('review', async () => 'x'))({}, ctx, client);
      return { afterStep, stepAfterCall };
    };

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({
      afterStep: { code: 'internal', details: { step: 'draft' } },
      stepAfterCall: { code: 'internal', details: { step: 'review' } },
    });
    expect(config.calls).toHaveLength(1);
  });

  it('done means 2: a run with different step and call names succeeds after a restart', async () => {
    const config = scripted([{ text: 'First draft.' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    let entered = 0;
    script = async (_input, ctx, client) => {
      const month = await ctx.step('collect', async () => 'October');
      const draft = await client.generate('draft', { instructions: 'Draft.', input: month });
      const after = await ctx.step('publish', async () => {
        entered += 1;
        if (entered === 1) await new Promise(() => {}); // The first execution stops here, as at a crash.
        return 'published';
      });
      return { text: draft.text, after };
    };

    const id = await submit(h);
    await waitUntil(() => entered === 1);
    await h.memory!.restart(id);
    await finished(h, id);

    expect(await status(h, id)).toBe('succeeded');
    expect((await view(h, id)).result).toEqual({ text: 'First draft.', after: 'published' });
    expect(config.calls).toHaveLength(1);
  });

  it('refuses a call outside a run with internal', async () => {
    const { llm: provider } = await start({ models: { default: ScriptedModel.configure(scripted([])) } });
    await expect(modelClient({ llm: provider, hooks: runHooks }).generate('draft', { instructions: 'x', input: 'x' })).rejects.toMatchObject({ code: 'internal' });
  });

  it('opens the adapter with the stored key model.<credentials>', async () => {
    const config = scripted([{ text: 'ok' }], { credentials: 'anthropic' });
    const { llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, secrets: { 'model.anthropic': 'sk-test' } });
    expect(config.opened).toEqual(['sk-test']);
    expect(provider.available('default')).toBe(true);
    expect(provider.store.secretReferences?.()).toEqual({ 'model.anthropic': ['model:default'] });
  });

  it('marks a model with a missing key unavailable, and its turns fail with source_unavailable', async () => {
    const missing = scripted([{ text: 'unused' }], { credentials: 'absent' });
    const broken = scripted([{ text: 'unused' }], { failOpen: true });
    const { h, llm: provider } = await start({
      models: { default: ScriptedModel.configure(missing), broken: ScriptedModel.configure(broken) },
      harness: { settings: { defaultRetry: { attempts: 1 } } },
    });
    expect(provider.available('default')).toBe(false);
    expect(provider.available('broken')).toBe(false);
    expect(h.lines.filter((line) => line.module === 'llm').map((line) => [line.model, line.error])).toEqual(
      expect.arrayContaining([['default', 'not_found'], ['broken', 'internal']]),
    );
    expect(JSON.stringify(h.lines)).not.toContain('refused the key');
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'x', input: 'x' });

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).error).toMatchObject({ code: 'source_unavailable', step: 'draft/turn-1' });
    expect(missing.calls).toHaveLength(0);
  });

  it('a running call finishes with the old key, a later call uses the new key, and the old adapter then closes', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const config = scripted([{ text: 'Old answer.', after: gate }, { text: 'New answer.' }], { credentials: 'vendor' });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, secrets: { 'model.vendor': 'key-1' } });
    script = async (_input, _ctx, client) => ({
      first: (await client.generate('first', { instructions: 'x', input: 'x' })).text,
      second: (await client.generate('second', { instructions: 'x', input: 'x' })).text,
    });

    const id = await submit(h);
    await waitUntil(() => config.calls.length === 1);
    await putSecret(h, 'model.vendor', 'key-2', h.carol);
    // The zelkova_secrets notification makes the provider open a fresh adapter with the new key.
    await waitUntil(() => config.opened?.length === 2);
    expect(config.opened).toEqual(['key-1', 'key-2']);
    expect(config.closed ?? []).toEqual([]);
    expect(provider.available('default')).toBe(true);

    open();
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({ first: 'Old answer.', second: 'New answer.' });
    expect(config.calls.map((call) => call.credential)).toEqual(['key-1', 'key-2']);
    expect(config.closed).toEqual(['key-1']);
    expect(JSON.stringify(h.lines)).not.toContain('key-');
  });

  it('closes the old adapter after llm.credentialDrainTimeout, and the retry in place uses the new key', async () => {
    const config = scripted(['hang', { text: 'New answer.' }], { credentials: 'vendor' });
    const { h } = await start({
      models: { default: ScriptedModel.configure(config) },
      settings: { credentialDrainTimeout: '50ms', callTimeout: '1s', retry: { attempts: 2 } },
      secrets: { 'model.vendor': 'key-1' },
    });
    script = caught((_ctx, client) => client.generate('draft', { instructions: 'x', input: 'x' }));

    const id = await submit(h);
    await waitUntil(() => config.calls.length === 1);
    await putSecret(h, 'model.vendor', 'key-2', h.carol);
    // The call still waits for its timeout, but the drain timeout closes its adapter.
    await waitUntil(() => config.closed?.length === 1);
    expect(config.closed).toEqual(['key-1']);
    expect(config.calls).toHaveLength(1);

    await finished(h, id);
    expect((await view(h, id)).result).toMatchObject({ ok: { text: 'New answer.' } });
    expect(config.calls.map((call) => call.credential)).toEqual(['key-1', 'key-2']);
  });

  it('keeps the current adapter when the adapter does not open with the new key', async () => {
    const config = scripted([{ text: 'ok' }], { credentials: 'vendor' });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, secrets: { 'model.vendor': 'key-1' } });
    config.failOpen = true;
    await putSecret(h, 'model.vendor', 'key-2', h.carol);
    await provider.secretChanged('model.vendor');

    expect(provider.available('default')).toBe(true);
    // The provider closes each failed adapter. It does not close the adapter with the current key.
    expect(config.closed ?? []).not.toContain('key-1');
    expect(h.lines.filter((line) => line.module === 'llm')).toContainEqual(
      expect.objectContaining({ level: 'error', model: 'default', error: 'internal' }),
    );
    expect(JSON.stringify(h.lines)).not.toContain('refused the key');
  });

  it('makes a model with a missing key available when the key arrives', async () => {
    const config = scripted([{ text: 'ok' }], { credentials: 'vendor' });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });
    expect(provider.available('default')).toBe(false);

    await putSecret(h, 'model.vendor', 'key-1', h.carol);
    await waitUntil(() => provider.available('default'));
    expect(config.opened).toEqual(['key-1']);
  });

  it('opens the adapter again when its key changes while startup opens it (#700)', async () => {
    const config = scripted([{ text: 'ok' }], {
      credentials: 'vendor',
      beforeOpen: async () => {
        // The key changes after the first open read it, and before the provider ends its startup.
        if (config.opened === undefined) await putSecret(harness!, 'model.vendor', 'key-2', harness!.carol);
      },
    });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, secrets: { 'model.vendor': 'key-1' } });

    await waitUntil(() => config.opened?.length === 2);
    expect(config.opened).toEqual(['key-1', 'key-2']);
    await waitUntil(() => config.closed?.length === 1);
    expect(config.closed).toEqual(['key-1']);
    await chatClient(provider, sessionCaller(h.alice)).generate({ instructions: 'Chat.', input: 'Hi.' });
    expect(config.calls.map((call) => call.credential)).toEqual(['key-2']);
  });

  it('times out an adapter call after llm.callTimeout, retries it in place, and then gives the error to the step', async () => {
    const clock = manualClock();
    const config = scripted(['hang', 'hang'], { clock });
    const { h } = await start({
      models: { default: ScriptedModel.configure(config) },
      settings: { callTimeout: '5s', retry: { attempts: 2 } },
      clock,
    });
    script = caught((_ctx, client) => client.generate('draft', { instructions: 'x', input: 'x' }));

    const id = await submit(h);
    await drive(h, clock, id, 500);

    expect((await view(h, id)).result).toEqual({ code: 'timeout', details: { timeoutMs: 5_000 } });
    expect(config.calls).toHaveLength(2);
    // 5 seconds of timeout and 1 second of backoff.
    expect(config.calls[1]!.at - config.calls[0]!.at).toBe(6_000);
  });

  it('does not retry an error outside rate_limited, source_unavailable and timeout', async () => {
    const config = scripted([{ error: new ZelkovaError('invalid_input', 'Too long.', { reason: 'context_too_long' }) }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = caught((_ctx, client) => client.generate('draft', { instructions: 'x', input: 'x' }));

    const id = await submit(h);
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({ code: 'invalid_input', details: { reason: 'context_too_long' } });
    expect(config.calls).toHaveLength(1);
  });

  it('returns a call to a tool that nobody offered to the model as invalid_input, and ends at maxTurns', async () => {
    const config = scripted([{ toolCall: 'lookup_customer' }, { text: 'Done without the tool.' }, { toolCall: 'x' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = async (_input, _ctx, client) => ({
      first: await client.generate('first', { instructions: 'x', input: 'x' }),
      second: await client.generate('second', { instructions: 'x', input: 'x', maxTurns: 1 }),
    });

    const id = await submit(h);
    await finished(h, id);

    const result = (await view(h, id)).result as Record<string, { text: string; turns: number; stopReason: string }>;
    expect(result.first).toMatchObject({ text: 'Done without the tool.', turns: 2, stopReason: 'end' });
    expect(result.second).toMatchObject({ turns: 1, stopReason: 'max_turns' });
    const toolMessage = config.calls[1]!.request.messages[2]!;
    expect(toolMessage.role).toBe('tool');
    expect(toolMessage.content[0]).toMatchObject({ type: 'tool_result', callId: 'call-1', isError: true });
    expect(JSON.parse((toolMessage.content[0] as { content: string }).content)).toMatchObject({ error: { code: 'invalid_input' } });
  });

  it('keeps a vendor part through the saved turn, and sends it back in its place', async () => {
    const data = { type: 'thinking', thinking: 'I need the tool.', signature: 'sig' };
    const config = scripted([{ toolCall: 'lookup_customer', vendor: data }, { text: 'Done.' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = async (_input, _ctx, client) => client.generate('ask', { instructions: 'x', input: 'x' });

    const id = await submit(h);
    await finished(h, id);

    const assistant = config.calls[1]!.request.messages[1]!;
    expect(assistant.role).toBe('assistant');
    expect(assistant.content).toEqual([
      { type: 'vendor', vendor: 'scripted', data },
      { type: 'tool_call', id: 'call-1', name: 'lookup_customer', input: {} },
    ]);
  });
});

describe('the allowed setting and the model permission', () => {
  it('a new model fails with model_not_allowed until an administrator allows it', async () => {
    const config = scripted([{ text: 'The draft.' }]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, allowNewModels: false });
    script = caught((_ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' }));

    const refused = await submit(h);
    await finished(h, refused);
    expect((await view(h, refused)).result).toEqual({ code: 'model_not_allowed', details: { reason: 'not_allowed', model: 'default' } });
    expect(config.calls).toHaveLength(0);

    await provider.admin.setAllowed(sessionCaller(h.carol), 'default', true);
    const allowed = await submit(h);
    await finished(h, allowed);
    expect((await view(h, allowed)).result).toMatchObject({ ok: { text: 'The draft.' } });
  });

  it('a caller without model:<name> gets permission_denied, and the adapter is not called', async () => {
    const config = scripted([{ text: 'unused' }]);
    const { h } = await start({
      models: { default: ScriptedModel.configure(scripted([])), private: ScriptedModel.configure(config) },
      granted: ['default'],
    });
    script = caught((_ctx, client) => client.generate('draft', { model: 'private', instructions: 'Draft.', input: 'x' }));

    const id = await submit(h);
    await finished(h, id);
    expect((await view(h, id)).result).toMatchObject({ code: 'permission_denied', details: { missing: ['model:private'] } });
    expect(config.calls).toHaveLength(0);
  });

  it('done means: an administrator disallows a model during a run, and the next turn fails with model_not_allowed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const config = scripted([{ text: 'First.', after: gate }, { text: 'unused' }]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = caught(async (_ctx, client) => {
      await client.generate('first', { instructions: 'Draft.', input: 'x' });
      return client.generate('second', { instructions: 'Draft.', input: 'y' });
    });

    const id = await submit(h);
    await waitUntil(() => config.calls.length === 1);
    await provider.admin.setAllowed(sessionCaller(h.carol), 'default', false);
    release();
    await finished(h, id);

    expect((await view(h, id)).result).toEqual({ code: 'model_not_allowed', details: { reason: 'not_allowed', model: 'default' } });
    expect(config.calls).toHaveLength(1);
  });

  it('lists each model with its allowed setting, availability, capabilities and price', async () => {
    const price = { inputPerMTok: 3, outputPerMTok: 15 };
    const { h, llm: provider } = await start({
      models: {
        default: ScriptedModel.configure(scripted([], { price })),
        keyless: ScriptedModel.configure(scripted([], { credentials: 'missing' })),
      },
      allowNewModels: false,
    });
    await provider.admin.setAllowed(sessionCaller(h.carol), 'default', true);

    expect(await provider.models()).toEqual([
      {
        name: 'default',
        kind: 'scripted',
        allowed: true,
        available: true,
        lastErrorCode: null,
        lastErrorAt: null,
        capabilities: { tools: false, structuredOutput: false, contextTokens: 100_000, images: false },
        price,
      },
      {
        name: 'keyless',
        kind: 'scripted',
        allowed: false,
        available: false,
        lastErrorCode: 'not_found',
        lastErrorAt: expect.any(String),
        capabilities: null,
        price: null,
      },
    ]);
  });

  it('keeps the allowed setting of a model at a restart, and allows only a model without a row', async () => {
    const models = { default: ScriptedModel.configure(scripted([])) };
    const { h, llm: provider } = await start({ models });
    await provider.admin.setAllowed(sessionCaller(h.carol), 'default', false);
    await provider.close();

    llm = await createLlm({
      models,
      secrets: h.store.secrets,
      store: h.store,
      access: h.access,
      allowNewModels: true,
      logger: h.logger,
      out: () => {},
    });
    expect((await llm.models())[0]).toMatchObject({ name: 'default', allowed: false });
  });

  it('setAllowed needs zelkova:models in a session, refuses an unknown model, and writes an admin entry', async () => {
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(scripted([])) }, allowNewModels: false });

    await expect(provider.admin.setAllowed(grantCaller(h.carol, ['model:default']), 'default', true)).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'session_required' },
    });
    await expect(provider.admin.setAllowed(sessionCaller(h.bob), 'default', true)).rejects.toMatchObject({
      code: 'permission_denied',
      details: { missing: ['zelkova:models'] },
    });
    await expect(provider.admin.setAllowed(sessionCaller(h.carol), 'unknown', true)).rejects.toMatchObject({ code: 'not_found' });

    await provider.admin.setAllowed(sessionCaller(h.carol), 'default', true);
    const { rows } = await h.pg.query<{ name: string; allowed: boolean; updated_by: string }>('select * from model_settings');
    expect(rows).toEqual([expect.objectContaining({ name: 'default', allowed: true, updated_by: h.carol })]);
    await h.logger.flush();
    const entries = await h.pg.query<{ account_id: string; meta: Record<string, unknown> }>(
      `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'model.set-allowed'`,
    );
    expect(entries.rows).toEqual([
      { account_id: h.carol, meta: { action: 'model.set-allowed', target: 'default', before: 'not_allowed', after: 'allowed' } },
    ]);
  });
});

describe('LLM provider startup', () => {
  it('lists each problem of the models', () => {
    const problems = checkModels(
      {
        'Bad Name': ScriptedModel.configure(scripted([])),
        plain: { target: PlainModel, config: {} } as unknown as ConfiguredModel,
      },
      resolveLlmSettings(),
    );
    expect(problems).toHaveLength(3);
    expect(problems.join('\n')).toContain('Bad Name');
    expect(problems.join('\n')).toContain('"plain"');
    expect(problems.join('\n')).toContain('llm.defaultModel');
  });

  it('refuses to start with invalid_input when the default model is not registered', async () => {
    const h = await newHarness();
    harness = h;
    await expect(
      createLlm({
        models: { other: ScriptedModel.configure(scripted([])) },
        secrets: h.store.secrets,
        store: h.store,
        access: h.access,
        logger: h.logger,
        out: () => {},
      }),
    ).rejects.toMatchObject({ code: 'invalid_input', details: { problems: [expect.stringContaining('llm.defaultModel')] } });
  });

  it('applies the setting defaults and refuses invalid settings', () => {
    expect(resolveLlmSettings()).toEqual({
      defaultModel: 'default',
      defaultMaxOutputTokens: 4_096,
      defaultMaxTurns: 10,
      callTimeoutMs: 120_000,
      retry: { attempts: 3 },
      credentialDrainTimeoutMs: 30_000,
    });
    expect(resolveLlmSettings({ credentialDrainTimeout: '5s' }).credentialDrainTimeoutMs).toBe(5_000);
    expect(() => resolveLlmSettings({ credentialDrainTimeout: '0s' })).toThrow(ZelkovaError);
    expect(() => resolveLlmSettings({ callTimeout: '2 minutes' as never })).toThrow(ZelkovaError);
    expect(() => resolveLlmSettings({ retry: { attempts: 0 } })).toThrow(ZelkovaError);
    expect(() => resolveLlmSettings({ defaultModel: 'Default' })).toThrow(ZelkovaError);
  });

  it('declares no secret for a model without credentials', () => {
    expect(llmContribution({ default: ScriptedModel.configure(scripted([])) }).secretReferences?.()).toEqual({});
  });
});

describe('the open of a model adapter whose host gives no answer (#695)', () => {
  /** Starts the provider with `default`, whose open waits until the test calls `end`, and `other`, which opens at once. */
  async function startWithHangingDefault(failOpen = false) {
    const clock = manualClock();
    let started = false;
    let end!: () => void;
    const answer = new Promise<void>((resolve) => {
      end = resolve;
    });
    const config = scripted([{ text: 'Hello.' }], {
      beforeOpen: async () => {
        started = true;
        await answer;
        config.failOpen = failOpen;
      },
    });
    const other = scripted([]);
    let ready = false;
    const pending = start({ models: { default: ScriptedModel.configure(config), other: ScriptedModel.configure(other) }, clock }).then((started) => {
      ready = true;
      return started;
    });
    await waitUntil(() => started);
    return { clock, config, end, pending, ready: () => ready };
  }

  it('startup waits 5 seconds, the model is unavailable, and it opens when its open ends', async () => {
    const { clock, config, end, pending, ready } = await startWithHangingDefault();
    clock.advance(4_999);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ready()).toBe(false);
    clock.advance(1);
    const { h, llm: provider } = await pending;

    expect(provider.available('default')).toBe(false);
    expect(provider.available('other')).toBe(true);
    expect((await provider.models()).map((m) => [m.name, m.available, m.lastErrorCode])).toEqual([
      ['default', false, null],
      ['other', true, null],
    ]);
    expect(h.lines.filter((line) => line.module === 'llm')).toEqual([
      expect.objectContaining({ level: 'warn', model: 'default', msg: 'A model adapter did not open in 5 seconds. The model is unavailable until the open ends.' }),
    ]);
    const chat = chatClient(provider, sessionCaller(h.alice));
    await expect(chat.generate({ instructions: 'Chat.', input: 'Hi.' })).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(config.calls).toHaveLength(0);

    end();
    await waitUntil(() => provider.available('default'));
    expect((await chat.generate({ instructions: 'Chat.', input: 'Hi.' })).text).toBe('Hello.');
    expect(h.lines.filter((line) => line.module === 'llm')).toHaveLength(1);
  });

  it('logs a first open that fails after the wait as a failed open, and the model stays unavailable', async () => {
    const { clock, end, pending } = await startWithHangingDefault(true);
    clock.advance(5_000);
    const { h, llm: provider } = await pending;

    end();
    await waitUntil(async () => (await provider.models())[0]?.lastErrorCode === 'internal');
    expect(provider.available('default')).toBe(false);
    expect(h.lines.filter((line) => line.module === 'llm').map((line) => line.msg)).toEqual([
      'A model adapter did not open in 5 seconds. The model is unavailable until the open ends.',
      'A model adapter did not open. The model is unavailable.',
    ]);
  });
});

describe('the retry of a failed open of a model adapter (#705)', () => {
  it('tries the open again after 1, 2, 4, 8, 16 and 32 seconds, then each 60 seconds, and opens when the host comes back', async () => {
    const clock = manualClock();
    const start0 = clock.now().getTime();
    // The time of each open, in seconds after startup.
    const tries: number[] = [];
    const config = scripted([{ text: 'Hello.' }], {
      failOpen: true,
      beforeOpen: async () => {
        tries.push((clock.now().getTime() - start0) / 1_000);
      },
    });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, clock });
    expect(provider.available('default')).toBe(false);

    const llmLines = () => h.lines.filter((line) => line.module === 'llm');
    for (const waitMs of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      const before = tries.length;
      clock.advance(waitMs - 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(tries).toHaveLength(before);
      clock.advance(1);
      // The failed open logs its line. The swap then sets the timer of the next retry.
      await waitUntil(() => llmLines().length === before + 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(tries).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183]);
    // Each failed retry logs its line. The model has no adapter, so the line says that it is unavailable.
    expect(llmLines()).toHaveLength(9);
    expect(new Set(llmLines().map((line) => line.msg))).toEqual(
      new Set(['A model adapter did not open. The model is unavailable.']),
    );

    // The host comes back. The next retry opens the model.
    config.failOpen = false;
    clock.advance(60_000);
    await waitUntil(() => provider.available('default'));
    expect(tries).toHaveLength(10);
    const chat = chatClient(provider, sessionCaller(h.alice));
    expect((await chat.generate({ instructions: 'Chat.', input: 'Hi.' })).text).toBe('Hello.');
    clock.advance(600_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tries).toHaveLength(10);
  });

  it('stops the retries at shutdown', async () => {
    const clock = manualClock();
    let tries = 0;
    const config = scripted([], {
      failOpen: true,
      beforeOpen: async () => {
        tries += 1;
      },
    });
    const { llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, clock });
    await provider.close();
    clock.advance(600_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tries).toBe(1);
  });
});

describe('retries and cost', () => {
  it('waits for retryAfter up to 60 seconds, and backs off from 1 second without it', () => {
    expect(retryDelayMs(1, { retryAfter: '2s' })).toBe(2_000);
    expect(retryDelayMs(1, { retryAfter: 500 })).toBe(500);
    expect(retryDelayMs(1, { retryAfter: '5m' })).toBe(RETRY_AFTER_MAX_MS);
    expect([1, 2, 3].map((n) => retryDelayMs(n, undefined))).toEqual([1_000, 2_000, 4_000]);
  });

  it('costs 0 for a model without a price', () => {
    expect(costOf({ inputTokens: 10, outputTokens: 10 }, undefined)).toBe(0);
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 0 }, { inputPerMTok: 3, outputPerMTok: 15 })).toBe(3);
  });
});

describe('the usage of a call that a fallback model answered (#752)', () => {
  const price = { inputPerMTok: 4, outputPerMTok: 20 };
  const fallbackPrice = { inputPerMTok: 5, outputPerMTok: 25 };
  // The requested model refused after 100 input tokens. The fallback model answered.
  const rescued = {
    inputTokens: 100,
    outputTokens: 10,
    cachedInputTokens: 0,
    servedBy: 'claude-opus-4-8',
    attempts: [
      { inputTokens: 100, outputTokens: 0, cachedInputTokens: 0, fallback: false },
      { model: 'claude-opus-4-8', fallback: true, inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
    ],
  };

  it('prices each attempt with the price of its model, and the refused attempt with the price of the requested model', () => {
    expect(callCostOf(rescued, { price, fallbackPrices: { 'claude-opus-4-8': fallbackPrice } })).toEqual({
      inputTokens: 200,
      outputTokens: 10,
      cachedInputTokens: 0,
      costUsd: (100 * 4 + 100 * 5 + 10 * 25) / 1_000_000,
      estimated: false,
    });
  });

  it('uses the price of the requested model for a fallback model without a price, and marks the cost as an estimate', () => {
    expect(callCostOf(rescued, { price, fallbackPrices: { 'claude-opus-5': fallbackPrice } })).toMatchObject({
      costUsd: (200 * 4 + 10 * 20) / 1_000_000,
      estimated: true,
    });
    expect(callCostOf(rescued, { price })).toMatchObject({ estimated: true });
    // A model without a price costs 0, and the cost is not an estimate.
    expect(callCostOf(rescued, {})).toMatchObject({ costUsd: 0, estimated: false });
    // A model without a price costs 0 also with fallbackPrices, because no budget limits it.
    expect(callCostOf(rescued, { fallbackPrices: { 'claude-opus-4-8': fallbackPrice } })).toMatchObject({ costUsd: 0, estimated: false });
    // A key of the object prototype is not a price.
    expect(callCostOf({ ...rescued, attempts: [{ ...rescued.attempts[1]!, model: 'constructor' }] }, { price, fallbackPrices: {} })).toMatchObject({ estimated: true });
  });

  it('prices a usage without attempts as before', () => {
    const usage = { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 100 };
    expect(callCostOf(usage, { price, fallbackPrices: { 'claude-opus-4-8': fallbackPrice } })).toEqual({
      ...usage,
      costUsd: costOf(usage, price),
      estimated: false,
    });
  });

  it('records servedBy and the estimate in model_calls, the log entry and the metrics, and counts each attempt', async () => {
    const config = scripted([{ text: 'Rescued.', usage: rescued }, { text: 'Plain.' }], { price });
    const calls: Array<[string, ModelCallUsage]> = [];
    const metrics = { modelCalled: (model: string, usage: ModelCallUsage) => calls.push([model, usage]) };
    const { h } = await start({ models: { default: ScriptedModel.configure(config) }, metrics });
    script = async (_input, _ctx, client) => {
      const first = await client.generate('first', { instructions: 'Answer.', input: 'x' });
      await client.generate('second', { instructions: 'Answer.', input: 'y' });
      return first.usage;
    };

    const id = await submit(h);
    await finished(h, id);

    const cost = (200 * 4 + 10 * 20) / 1_000_000;
    expect((await view(h, id)).result).toEqual({ inputTokens: 200, outputTokens: 10, cachedInputTokens: 0, costUsd: cost });
    const rows = await usageRows(h, id);
    expect(rows.map((row) => [row.step, row.input_tokens, row.output_tokens, row.served_by, row.cost_estimated])).toEqual([
      ['first/turn-1', 200, 10, 'claude-opus-4-8', true],
      ['second/turn-1', 1_000, 500, null, false],
    ]);
    expect(Number(rows[0]!.cost_usd)).toBeCloseTo(cost, 6);
    expect(calls[0]).toEqual(['default', { inputTokens: 200, outputTokens: 10, costUsd: cost, servedBy: 'claude-opus-4-8' }]);
    expect(calls[1]![1]).not.toHaveProperty('servedBy');
    const [rescuedEntry, plainEntry] = await logRows(h, id, 'model.call');
    expect(rescuedEntry).toMatchObject({
      meta: { call: 'first', servedBy: 'claude-opus-4-8', costEstimated: true },
      usage: { inputTokens: 200, outputTokens: 10, costUsd: cost },
    });
    expect(plainEntry!.meta).not.toHaveProperty('servedBy');
    expect(plainEntry!.meta).not.toHaveProperty('costEstimated');
  });
});

describe('usage records', () => {
  const price = { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3 };
  const turnCost = (1_000 * 3 + 100 * 0.3 + 500 * 15) / 1_000_000;

  it('records each turn in model_calls and adds it to the run, the workflow and the account in model_spend', async () => {
    const clock = manualClock();
    const config = scripted([{ text: 'The draft.' }], { price, clock });
    const { h } = await start({ models: { default: ScriptedModel.configure(config) }, clock });
    script = (_input, _ctx, client) => client.generate('draft-report', { instructions: 'Draft.', input: 'x' });

    const id = await submit(h);
    await drive(h, clock, id);

    const [row, ...rest] = await usageRows(h, id);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      run_id: id,
      step: 'draft-report/turn-1',
      account_id: h.alice,
      workflow: 'drafter',
      purpose: 'workflow',
      model: 'default',
      input_tokens: 1_000,
      output_tokens: 500,
      cached_input_tokens: 100,
      error_code: null,
    });
    expect(row!.id).toMatch(/^mcall_[0-9A-Z]{26}$/);
    expect(Number(row!.cost_usd)).toBeCloseTo(turnCost, 6);
    // The retention job deletes the row 13 months later.
    expect(row!.purge_after.toISOString()).toBe(usagePurgeAfter(row!.created_at).toISOString());
    expect(usagePurgeAfter(new Date('2026-11-26T00:00:00.000Z')).toISOString()).toBe('2027-12-26T00:00:00.000Z');
    // A day that the target month lacks goes to the last day of that month.
    expect(usagePurgeAfter(new Date('2027-01-31T10:20:30.400Z')).toISOString()).toBe('2028-02-29T10:20:30.400Z');
    expect(usagePurgeAfter(new Date('2026-01-31T00:00:00.000Z')).toISOString()).toBe('2027-02-28T00:00:00.000Z');

    const spend = await spendRows(h);
    expect(spend.map((r) => [r.scope, r.target, r.period, r.input_tokens, r.output_tokens])).toEqual([
      ['account', h.alice, '2026-11', '1000', '500'],
      ['run', id, '', '1000', '500'],
      ['workflow', 'drafter', '2026-11', '1000', '500'],
    ]);
    for (const r of spend) expect(Number(r.cost_usd)).toBeCloseTo(turnCost, 6);
  });

  it('the model_calls rows sum to the usage that generate returns', async () => {
    const config = scripted([{ toolCall: 'lookup_customer' }, { toolCall: 'lookup_customer' }, { text: 'Acme is c1.' }], { price, tools: true });
    const toolSet = {
      definitions: [{ name: 'lookup_customer', description: 'Find a customer', inputSchema: { type: 'object' } }],
      check: async () => ({ ok: true as const, approval: null }),
      run: async () => ({ ok: true as const, value: { id: 'c1' } }),
    };
    const { h } = await start({ models: { default: ScriptedModel.configure(config) }, tools: { forModel: () => toolSet } });
    script = (_input, _ctx, client) => client.generate('bill', { instructions: 'Bill.', input: 'acme', tools: ['lookup_customer'] });

    const id = await submit(h);
    await finished(h, id);

    const result = (await view(h, id)).result as { turns: number; usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number } };
    expect(result.turns).toBe(3);
    const rows = await usageRows(h, id);
    expect(rows.map((row) => row.step)).toEqual(['bill/turn-1', 'bill/turn-2', 'bill/turn-3']);
    const sum = (pick: (row: UsageRow) => number): number => rows.reduce((total, row) => total + pick(row), 0);
    expect(sum((row) => row.input_tokens)).toBe(result.usage.inputTokens);
    expect(sum((row) => row.output_tokens)).toBe(result.usage.outputTokens);
    expect(sum((row) => row.cached_input_tokens)).toBe(result.usage.cachedInputTokens);
    expect(sum((row) => Number(row.cost_usd))).toBeCloseTo(result.usage.costUsd, 6);
    const run = (await spendRows(h)).find((row) => row.scope === 'run')!;
    expect(Number(run.input_tokens)).toBe(result.usage.inputTokens);
  });

  it('a run that replays a saved turn does not record the turn again', async () => {
    const config = scripted([{ text: 'First draft.' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    let entered = 0;
    script = async (_input, ctx, client) => {
      const draft = await client.generate('draft', { instructions: 'Draft.', input: 'October' });
      await ctx.step('after', async () => {
        entered += 1;
        if (entered === 1) await new Promise(() => {}); // The first execution stops here, as at a crash.
        return 'saved';
      });
      return draft.text;
    };

    const id = await submit(h);
    await waitUntil(() => entered === 1);
    await h.memory!.restart(id);
    await finished(h, id);

    expect(config.calls).toHaveLength(1);
    expect(await usageRows(h, id)).toHaveLength(1);
    expect((await spendRows(h)).find((row) => row.scope === 'run')?.input_tokens).toBe('1000');
  });

  it('an instance that stops after the record and before the save records the turn again', async () => {
    const config = scripted([{ text: 'Lost draft.' }, { text: 'Draft.' }], { price });
    let recorded = 0;
    const { h } = await start({
      models: { default: ScriptedModel.configure(config) },
      // The first commit of a usage record ends, and then the execution stops, as at a crash.
      store: (store) => ({
        db: store.db,
        transaction: (async (fn: Parameters<typeof store.transaction>[0]) => {
          const result = await store.transaction(fn);
          recorded += 1;
          if (recorded === 1) await new Promise(() => {});
          return result;
        }) as typeof store.transaction,
      }),
    });
    script = async (_input, _ctx, client) => (await client.generate('draft', { instructions: 'Draft.', input: 'x' })).text;

    const id = await submit(h);
    await waitUntil(() => recorded === 1);
    await h.memory!.restart(id);
    await finished(h, id);

    expect((await view(h, id)).result).toBe('Draft.');
    expect(config.calls).toHaveLength(2);
    const rows = await usageRows(h, id);
    expect(rows.map((row) => row.step)).toEqual(['draft/turn-1', 'draft/turn-1']);
    const run = (await spendRows(h)).find((row) => row.scope === 'run')!;
    expect(run.input_tokens).toBe('2000');
    expect(Number(run.cost_usd)).toBeCloseTo(2 * turnCost, 6);
  });

  it('a model with no price records its tokens and a cost of 0', async () => {
    const config = scripted([{ text: 'Free.' }]);
    const { h } = await start({ models: { default: ScriptedModel.configure(config) } });
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' });

    const id = await submit(h);
    await finished(h, id);

    const [row] = await usageRows(h, id);
    expect(row).toMatchObject({ input_tokens: 1_000, output_tokens: 500, cached_input_tokens: 100 });
    expect(Number(row!.cost_usd)).toBe(0);
    const spend = await spendRows(h);
    expect(spend).toHaveLength(3);
    for (const r of spend) expect([Number(r.cost_usd), r.input_tokens]).toEqual([0, '1000']);
  });

  it('records a failed adapter call with its error code, and adds no spend for it', async () => {
    const clock = manualClock();
    const config = scripted([{ error: new ZelkovaError('rate_limited', 'Slow down.', { retryAfter: '1s' }) }, { text: 'The draft.' }], { clock });
    const { h } = await start({ models: { default: ScriptedModel.configure(config) }, clock });
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' });

    const id = await submit(h);
    await drive(h, clock, id);

    const rows = await usageRows(h, id);
    expect(rows.map((row) => [row.step, row.error_code, row.input_tokens, Number(row.cost_usd)])).toEqual([
      ['draft/turn-1', 'rate_limited', 0, 0],
      ['draft/turn-1', null, 1_000, 0],
    ]);
    expect((await spendRows(h)).find((row) => row.scope === 'run')?.input_tokens).toBe('1000');
  });

  it('the retention job deletes model_calls rows, and model_spend rows not updated, after 13 months', async () => {
    const clock = manualClock();
    const config = scripted([{ text: 'One.' }, { text: 'Two.' }], { clock });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, clock });
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' });

    const first = await submit(h);
    await drive(h, clock, first);
    clock.advance(2 * 24 * 60 * 60 * 1_000); // Two days later, in the same month.
    const second = await submit(h);
    await drive(h, clock, second);

    // One day after the first records expire. The second run updated the account and the workflow rows.
    const later = new Date(usagePurgeAfter(new Date('2026-11-26T00:00:00.000Z')).getTime() + 24 * 60 * 60 * 1_000);
    const result = await runRetention({ db: h.store.db, contributions: [provider.store], batchSize: 10, maxRuntimeMs: 60_000, clock: manualClock(later) });

    expect(result.targets.map((t) => [t.table, t.deleted])).toEqual([['model_calls', 1], ['model_spend', 1]]);
    expect(await usageRows(h, first)).toEqual([]);
    expect(await usageRows(h, second)).toHaveLength(1);
    expect((await spendRows(h)).map((row) => [row.scope, row.target])).toEqual([
      ['account', h.alice],
      ['run', second],
      ['workflow', 'drafter'],
    ]);
  });
});

describe('chat calls', () => {
  /** Each `model_calls` row of a chat call, in creation order. */
  async function chatRows(h: Harness): Promise<UsageRow[]> {
    const { rows } = await h.pg.query<UsageRow>("select * from model_calls where purpose = 'chat' order by id");
    return rows;
  }

  async function chatError(fn: () => Promise<unknown>): Promise<{ code: string; details: unknown }> {
    try {
      await fn();
    } catch (error) {
      if (error instanceof ZelkovaError) return { code: error.code, details: error.details ?? null };
      throw error;
    }
    throw new Error('The chat call did not fail.');
  }

  it('a chat call records purpose chat with no run, step or workflow, and adds only to the account', async () => {
    const price = { inputPerMTok: 3, outputPerMTok: 15 };
    const config = scripted([{ text: 'Hello.' }], { price });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });

    const result = await chatClient(provider, sessionCaller(h.alice)).generate({
      instructions: 'Chat.',
      input: 'And now?',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi.' }] }, { role: 'assistant', content: [{ type: 'text', text: 'Hi there.' }] }],
    });

    expect(result).toMatchObject({ text: 'Hello.', model: 'default', turns: 1, stopReason: 'end' });
    // The messages come before the input, and the request offers no tools.
    expect(config.calls[0]!.request.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', [{ type: 'text', text: 'Hi.' }]],
      ['assistant', [{ type: 'text', text: 'Hi there.' }]],
      ['user', [{ type: 'text', text: 'And now?' }]],
    ]);
    expect(config.calls[0]!.request.tools).toBeUndefined();
    const [row, ...rest] = await chatRows(h);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ run_id: null, step: null, workflow: null, account_id: h.alice, purpose: 'chat', model: 'default', input_tokens: 1_000 });
    expect((await spendRows(h)).map((r) => [r.scope, r.target, r.input_tokens])).toEqual([['account', h.alice, '1000']]);
  });

  it('a caller without model:<name> gets permission_denied, and the adapter is not called', async () => {
    const config = scripted([{ text: 'unused' }]);
    const { h, llm: provider } = await start({
      models: { default: ScriptedModel.configure(scripted([])), private: ScriptedModel.configure(config) },
      granted: ['default'],
    });

    const error = await chatError(() => chatClient(provider, sessionCaller(h.alice)).generate({ model: 'private', instructions: 'Chat.', input: 'x' }));
    expect(error).toMatchObject({ code: 'permission_denied', details: { missing: ['model:private'] } });
    expect(config.calls).toHaveLength(0);
  });

  it('a model that nobody allowed gives model_not_allowed', async () => {
    const config = scripted([{ text: 'unused' }]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) }, allowNewModels: false });

    const error = await chatError(() => chatClient(provider, sessionCaller(h.alice)).generate({ instructions: 'Chat.', input: 'x' }));
    expect(error).toEqual({ code: 'model_not_allowed', details: { reason: 'not_allowed', model: 'default' } });
    expect(config.calls).toHaveLength(0);
  });

  it('returns the parsed output, and fails as a workflow call does for an invalid output', async () => {
    const config = scripted([{ text: '{"action":"reply"}' }, { text: 'not JSON' }, { text: '{"action":7}' }]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });
    const chat = chatClient(provider, sessionCaller(h.alice));
    const output = z.object({ action: z.string() });

    const result = await chat.generate({ instructions: 'Chat.', input: 'x', output });
    expect(result.output).toEqual({ action: 'reply' });

    const error = await chatError(() => chat.generate({ instructions: 'Chat.', input: 'x', output }));
    expect(error).toEqual({ code: 'non_retryable', details: { reason: 'invalid_model_output', model: 'default', call: 'chat' } });
    expect(config.calls).toHaveLength(3);
  });

  it('refuses a chat call with tools', async () => {
    const config = scripted([]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });

    const request = { instructions: 'Chat.', input: 'x', tools: ['lookup_customer'] };
    const error = await chatError(() => chatClient(provider, sessionCaller(h.alice)).generate(request));
    expect(error).toMatchObject({ code: 'invalid_input', details: { field: 'tools' } });
    expect(config.calls).toHaveLength(0);
  });

  it('refuses an image for a model without image support, with the reason', async () => {
    const config = scripted([]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });

    const request = { instructions: 'Chat.', input: 'x', images: [{ url: 'https://example.com/cat.jpg' }] };
    const error = await chatError(() => chatClient(provider, sessionCaller(h.alice)).generate(request));
    expect(error).toEqual({ code: 'invalid_input', details: { model: 'default', reason: 'images_not_supported' } });
    expect(config.calls).toHaveLength(0);
  });

  it('no prompt or response text of a chat call appears in model_calls or in a log entry', async () => {
    const marker = 'MARKER-15-chat';
    const config = scripted([{ text: `${marker} response` }]);
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });

    await chatClient(provider, sessionCaller(h.alice)).generate({
      instructions: `${marker} instructions`,
      input: `${marker} input`,
      messages: [{ role: 'user', content: [{ type: 'text', text: `${marker} earlier` }] }],
    });

    await h.logger.flush();
    const { rows } = await h.pg.query<LogRow>("select * from logs where kind = 'model.call' order by id");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ account_id: h.alice, run_id: null, data_enc: null });
    expect(JSON.stringify(rows)).not.toContain(marker);
    const calls = await chatRows(h);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(marker);
  });
});

describe('budgets and usage', () => {
  /** 20,000 USD per million output tokens: one scripted reply of 500 output tokens costs 10 USD. */
  const TEN_USD = { inputPerMTok: 0, outputPerMTok: 20_000, cachedInputPerMTok: 0 };

  async function failure(fn: () => Promise<unknown>): Promise<{ code: string; details: unknown }> {
    try {
      await fn();
    } catch (error) {
      if (error instanceof ZelkovaError) return { code: error.code, details: error.details ?? null };
      throw error;
    }
    throw new Error('The call did not fail.');
  }

  async function budgetEntries(h: Harness): Promise<Array<Record<string, unknown>>> {
    await h.logger.flush();
    const { rows } = await h.pg.query<{ meta: Record<string, unknown> }>(
      "select meta from logs where kind = 'admin' and meta->>'action' like 'budget.%' order by id",
    );
    return rows.map((row) => row.meta);
  }

  it('a chat call counts against the account budget only, and a spent account budget refuses chat and workflow calls', async () => {
    const config = scripted([{ text: 'One.' }, { text: 'Two.' }, { text: 'unused' }], { price: TEN_USD });
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });
    const carol = sessionCaller(h.carol);
    const chat = chatClient(provider, sessionCaller(h.alice));
    // A chat call has no run and no workflow, so these budgets do not apply to it.
    await provider.admin.setBudget(carol, { scope: 'workflow', target: '*', limitUsd: 0 });
    await provider.admin.setBudget(carol, { scope: 'run', target: '*', limitUsd: 0 });
    await provider.admin.setBudget(carol, { scope: 'account', target: h.alice, limitUsd: 20 });

    expect((await chat.generate({ instructions: 'Chat.', input: 'x' })).text).toBe('One.');
    expect((await chat.generate({ instructions: 'Chat.', input: 'y' })).text).toBe('Two.');
    const refused = await failure(() => chat.generate({ instructions: 'Chat.', input: 'z' }));
    expect(refused).toEqual({ code: 'budget_exceeded', details: { scope: 'account', target: h.alice, limitUsd: 20, spentUsd: 20 } });

    await provider.admin.setBudget(carol, { scope: 'workflow', target: '*', limitUsd: null });
    await provider.admin.setBudget(carol, { scope: 'run', target: '*', limitUsd: null });
    script = caught((_ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' }));
    const id = await submit(h);
    await finished(h, id);
    expect((await view(h, id)).result).toMatchObject({ code: 'budget_exceeded', details: { scope: 'account', limitUsd: 20 } });
    expect(config.calls).toHaveLength(2);
  });

  it('setBudget needs zelkova:models in a session, checks the scope, the limit and the target, and writes one entry for each change', async () => {
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(scripted([])) } });
    const carol = sessionCaller(h.carol);
    const set = (budget: { scope: string; target: string; limitUsd: number | null }) =>
      failure(() => provider.admin.setBudget(carol, budget as Parameters<typeof provider.admin.setBudget>[1]));

    expect(await failure(() => provider.admin.setBudget(grantCaller(h.carol, []), { scope: 'account', target: '*', limitUsd: 1 }))).toMatchObject({
      code: 'permission_denied',
      details: { reason: 'session_required' },
    });
    expect(await failure(() => provider.admin.setBudget(sessionCaller(h.bob), { scope: 'account', target: '*', limitUsd: 1 }))).toMatchObject({
      code: 'permission_denied',
      details: { missing: ['zelkova:models'] },
    });
    expect(await set({ scope: 'team', target: '*', limitUsd: 1 })).toMatchObject({ code: 'invalid_input', details: { field: 'scope' } });
    for (const limitUsd of [-1, 1.234, 10_000_000_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await set({ scope: 'account', target: '*', limitUsd })).toMatchObject({ code: 'invalid_input', details: { field: 'limitUsd' } });
    }
    expect(await set({ scope: 'account', target: 'acc_unknown', limitUsd: 1 })).toMatchObject({ code: 'not_found' });
    expect(await set({ scope: 'run', target: 'payroll', limitUsd: 1 })).toMatchObject({ code: 'not_found' });

    await provider.admin.setBudget(carol, { scope: 'workflow', target: 'drafter', limitUsd: 9_999_999_999.99 });
    await provider.admin.setBudget(carol, { scope: 'account', target: h.alice, limitUsd: 10 });
    await provider.admin.setBudget(carol, { scope: 'account', target: '*', limitUsd: 0.5 });
    await provider.admin.setBudget(carol, { scope: 'account', target: h.alice, limitUsd: 12.25 });
    // A removal of a budget that does not exist changes nothing and writes no entry.
    await provider.admin.setBudget(carol, { scope: 'run', target: 'drafter', limitUsd: null });
    await provider.admin.setBudget(carol, { scope: 'account', target: '*', limitUsd: null });

    expect(await provider.admin.budgets(carol)).toEqual([
      { scope: 'account', target: h.alice, limitUsd: 12.25, updatedBy: h.carol, updatedAt: expect.any(String) },
      { scope: 'workflow', target: 'drafter', limitUsd: 9_999_999_999.99, updatedBy: h.carol, updatedAt: expect.any(String) },
    ]);
    expect(await budgetEntries(h)).toEqual([
      { action: 'budget.set', scope: 'workflow', target: 'drafter', after: 9_999_999_999.99 },
      { action: 'budget.set', scope: 'account', target: h.alice, after: 10 },
      { action: 'budget.set', scope: 'account', target: '*', after: 0.5 },
      { action: 'budget.set', scope: 'account', target: h.alice, before: 10, after: 12.25 },
      { action: 'budget.remove', scope: 'account', target: '*', before: 0.5 },
    ]);
    expect(await failure(() => provider.admin.budgets(sessionCaller(h.bob)))).toMatchObject({ code: 'permission_denied' });
  });

  it('the usage of a month counts each call and each failed call, and groups by model, account or workflow', async () => {
    const config = scripted(
      [{ text: 'One.' }, { text: 'Two.' }, { error: new ZelkovaError('non_retryable', 'The vendor refused the request.') }, { text: 'Run.' }],
      { price: TEN_USD },
    );
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(config) } });
    const carol = sessionCaller(h.carol);
    const chat = chatClient(provider, sessionCaller(h.alice));
    await chat.generate({ instructions: 'Chat.', input: 'x' });
    await chat.generate({ instructions: 'Chat.', input: 'y' });
    await failure(() => chat.generate({ instructions: 'Chat.', input: 'z' }));
    script = (_input, _ctx, client) => client.generate('draft', { instructions: 'Draft.', input: 'x' });
    await finished(h, await submit(h));

    const month = new Date().toISOString().slice(0, 7);
    const tokens = (calls: number) => ({ inputTokens: 1_000 * calls, outputTokens: 500 * calls, cachedInputTokens: 100 * calls });
    expect(await provider.admin.usage(carol, { month, groupBy: 'model' })).toEqual([
      { key: 'default', costUsd: 30, ...tokens(3), calls: 4, failedCalls: 1 },
    ]);
    expect(await provider.admin.usage(carol, { month, groupBy: 'account' })).toEqual([
      { key: h.alice, costUsd: 30, ...tokens(3), calls: 4, failedCalls: 1 },
    ]);
    expect(await provider.admin.usage(carol, { month, groupBy: 'workflow' })).toEqual([
      { key: null, costUsd: 20, ...tokens(2), calls: 3, failedCalls: 1 },
      { key: 'drafter', costUsd: 10, ...tokens(1), calls: 1, failedCalls: 0 },
    ]);
    expect(await provider.admin.usage(carol, { month: '2020-01', groupBy: 'model' })).toEqual([]);
  });

  it('usage refuses a later month, a value that is not YYYY-MM, an unknown group and a caller without zelkova:models', async () => {
    const { h, llm: provider } = await start({ models: { default: ScriptedModel.configure(scripted([])) } });
    const carol = sessionCaller(h.carol);
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
    const month = now.toISOString().slice(0, 7);
    for (const query of [{ month: next, groupBy: 'model' }, { month: '2026-13', groupBy: 'model' }, { month, groupBy: 'run' }]) {
      expect(await failure(() => provider.admin.usage(carol, query as { month: string; groupBy: 'model' }))).toMatchObject({ code: 'invalid_input' });
    }
    expect(await failure(() => provider.admin.usage(sessionCaller(h.bob), { month, groupBy: 'model' }))).toMatchObject({
      code: 'permission_denied',
      details: { missing: ['zelkova:models'] },
    });
  });
});
