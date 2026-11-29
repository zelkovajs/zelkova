import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ZelkovaError } from '@zelkovajs/core/contracts';
import { modelAdapterKindOf } from '@zelkovajs/core/contracts';
import { modelAdapterConformance } from '@zelkovajs/core/testing';

import type Anthropic from '@anthropic-ai/sdk';

import { AnthropicModel, DEFAULT_CONTEXT_TOKENS, retryAfterMs, toParams, toResponse } from '../src/index.js';
import { startFakeAnthropic } from './support/fake-anthropic.js';
import type { FakeAnthropic } from './support/fake-anthropic.js';

// The SDK sends each request through the global fetch. The test records each host, so
// the last test can show that no request left this machine.
const hosts: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  hosts.push(new URL(url).host);
  return realFetch(input, init);
};

const MODEL = 'claude-sonnet-5-5';
const NO_SCHEMA_MODEL = 'claude-haiku-4-5';

let fake: FakeAnthropic;
const fakeProxy = {
  get credential() { return fake.credential; },
  reply: (...args: Parameters<FakeAnthropic['reply']>) => fake.reply(...args),
  received: () => fake.received(),
  closedByClient: () => fake.closedByClient(),
  reset: () => fake.reset(),
};

beforeAll(async () => {
  fake = await startFakeAnthropic([
    { id: MODEL, maxInputTokens: 1_000_000, structuredOutputs: true },
    { id: NO_SCHEMA_MODEL, maxInputTokens: 200_000, structuredOutputs: false },
  ]);
});

afterAll(async () => {
  await fake.close();
  globalThis.fetch = realFetch;
});

describe('done means 1: the Anthropic adapter passes the model conformance suite', () => {
  describe('a model with structured output', () => {
    modelAdapterConformance(async () => new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl }), fakeProxy);
  });
  describe('a model without structured output', () => {
    modelAdapterConformance(async () => new AnthropicModel({ model: NO_SCHEMA_MODEL, baseUrl: fake.baseUrl }), fakeProxy);
  });
});

describe('the Anthropic adapter', () => {
  it('carries the kind anthropic and a static configure', () => {
    expect(modelAdapterKindOf(AnthropicModel)).toBe('anthropic');
    const configured = AnthropicModel.configure({ model: MODEL, credentials: 'anthropic', price: { inputPerMTok: 2, outputPerMTok: 10 } });
    expect(configured.target).toBe(AnthropicModel);
    expect(configured.config.model).toBe(MODEL);
  });

  it('refuses a configuration without a model ID', () => {
    expect(() => new AnthropicModel({ model: '' })).toThrow(ZelkovaError);
  });

  it('reads the context size and structured output from the Models API at open', async () => {
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl });
    expect(adapter.capabilities).toEqual({ tools: false, structuredOutput: false, contextTokens: DEFAULT_CONTEXT_TOKENS });
    await adapter.open(fake.credential);
    expect(adapter.capabilities).toEqual({ tools: false, structuredOutput: true, contextTokens: 1_000_000 });
    await adapter.close();
  });

  it('fails open with source_unavailable and model_not_found for an unknown model', async () => {
    const adapter = new AnthropicModel({ model: 'claude-unknown', baseUrl: fake.baseUrl });
    const error = await adapter.open(fake.credential).catch((raw: unknown) => raw);
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('source_unavailable');
    expect((error as ZelkovaError).details?.reason).toBe('model_not_found');
  });

  it('fails a call with source_unavailable before open', async () => {
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl });
    const call = adapter.complete(
      { system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }], maxOutputTokens: 10 },
      { signal: new AbortController().signal, idempotencyKey: 'k' },
    );
    await expect(call).rejects.toMatchObject({ code: 'source_unavailable' });
  });

  it('sends the idempotency key, no temperature and the schema without $schema', async () => {
    fake.reset();
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl });
    await adapter.open(fake.credential);
    fake.reply({ kind: 'text', text: '{"word":"Hi"}' });
    await adapter.complete(
      {
        system: 'Reply with JSON.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        maxOutputTokens: 64,
        temperature: 0.2,
        responseSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false },
      },
      { signal: new AbortController().signal, idempotencyKey: 'run_1:draft/turn-1' },
    );
    const [body] = fake.bodies();
    expect(body).not.toHaveProperty('temperature');
    expect(body?.model).toBe(MODEL);
    expect(body?.output_config).toEqual({ format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false } } });
    expect(fake.headers()[0]?.['idempotency-key']).toBe('run_1:draft/turn-1');
    // The SDK must not retry. The LLM provider retries in place.
    expect(fake.headers()[0]?.['x-stainless-retry-count'] ?? '0').toBe('0');
    await adapter.close();
  });

  it('does not retry a failed call itself', async () => {
    fake.reset();
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl });
    await adapter.open(fake.credential);
    fake.reply({ kind: 'overloaded' });
    fake.reply({ kind: 'text', text: 'Hi' });
    await expect(adapter.complete(
      { system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }], maxOutputTokens: 10 },
      { signal: new AbortController().signal, idempotencyKey: 'k' },
    )).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(fake.received()).toHaveLength(1);
    await adapter.close();
  });

  it('refuses tools and tool results, which arrive in milestone 3', () => {
    expect(() => toParams(MODEL, {
      system: '',
      messages: [],
      tools: [{ name: 'lookup', description: 'Looks up.', inputSchema: {} }],
      maxOutputTokens: 10,
    }, true)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => toParams(MODEL, {
      system: '',
      messages: [{ role: 'tool', content: [{ type: 'tool_result', callId: 'c', content: '{}', isError: false }] }],
      maxOutputTokens: 10,
    }, true)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  });

  it('maps a refusal to non_retryable with model_refused, and skips thinking blocks', () => {
    const base = {
      id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 },
    };
    const refused = { ...base, content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } };
    expect(() => toResponse(refused as unknown as Anthropic.Message)).toThrow(expect.objectContaining({
      code: 'non_retryable',
      details: { reason: 'model_refused', category: 'cyber' },
    }));
    const answered = {
      ...base,
      stop_reason: 'end_turn',
      stop_details: null,
      content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Hi', citations: null }],
    };
    expect(toResponse(answered as unknown as Anthropic.Message)).toEqual({
      content: [{ type: 'text', text: 'Hi' }],
      stopReason: 'end',
      usage: { inputTokens: 8, outputTokens: 1, cachedInputTokens: 2 },
    });
  });

  it('reads the retry delay from retry-after-ms, retry-after seconds and retry-after dates', () => {
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '1500' }))).toBe(1_500);
    expect(retryAfterMs(new Headers({ 'retry-after': '3' }))).toBe(3_000);
    const date = new Date(Date.now() + 10_000).toUTCString();
    const fromDate = retryAfterMs(new Headers({ 'retry-after': date }));
    expect(fromDate).toBeGreaterThan(5_000);
    expect(fromDate).toBeLessThanOrEqual(10_000);
    expect(retryAfterMs(new Headers())).toBeUndefined();
    expect(retryAfterMs(undefined)).toBeUndefined();
  });
});

describe('done means 2', () => {
  it('no test calls the real vendor API', () => {
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set([new URL(fake.baseUrl).host]));
  });
});
