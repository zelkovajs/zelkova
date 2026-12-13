import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import { modelAdapterKindOf } from '@zelkovajs/adapter-kit/contracts';
import { modelAdapterConformance } from '@zelkovajs/core/testing';

import { APIError } from '@anthropic-ai/sdk';
import type Anthropic from '@anthropic-ai/sdk';

import { AnthropicModel, DEFAULT_CONTEXT_TOKENS, mapError, retryAfterMs, toParams, toResponse } from '../src/index.js';
import { OPEN_TIMEOUT_MS } from '../src/anthropic.js';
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
    expect(adapter.capabilities).toEqual({ tools: true, structuredOutput: false, contextTokens: DEFAULT_CONTEXT_TOKENS });
    await adapter.open(fake.credential);
    expect(adapter.capabilities).toEqual({ tools: true, structuredOutput: true, contextTokens: 1_000_000 });
    await adapter.close();
  });

  it('fails open with source_unavailable and model_not_found for an unknown model', async () => {
    const adapter = new AnthropicModel({ model: 'claude-unknown', baseUrl: fake.baseUrl });
    const error = await adapter.open(fake.credential).catch((raw: unknown) => raw);
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('source_unavailable');
    expect((error as ZelkovaError).details?.reason).toBe('model_not_found');
  });

  it('ends open after OPEN_TIMEOUT_MS with source_unavailable and the reason timeout when the host gives no answer (#705)', async () => {
    // A fetch that gets no answer: it ends only when its signal aborts. No request leaves this process.
    const recorded = globalThis.fetch;
    globalThis.fetch = (_input, init) =>
      new Promise((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const open = new AnthropicModel({ model: MODEL, baseUrl: 'http://127.0.0.1:9' }).open('sk-ant-test').catch((raw: unknown) => raw).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await open).toMatchObject({ code: 'source_unavailable', details: { reason: 'timeout' } });
    } finally {
      vi.useRealTimers();
      globalThis.fetch = recorded;
    }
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

  it('sends each thinking block back unchanged and in its place in the tool loop', async () => {
    fake.reset();
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl });
    await adapter.open(fake.credential);
    const tools = [{ name: 'lookup', description: 'Looks up.', inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' } }];
    const user = { role: 'user' as const, content: [{ type: 'text' as const, text: 'Find c-1.' }] };
    const ctx = { signal: new AbortController().signal, idempotencyKey: 'k' };
    fake.reply({ kind: 'tool_call', calls: [{ id: 'toolu_1', name: 'lookup', input: { id: 'c-1' } }] });
    const first = await adapter.complete({ system: '', messages: [user], tools, maxOutputTokens: 64 }, ctx);
    expect(first.content).toEqual([
      { type: 'vendor', vendor: 'anthropic', data: { type: 'thinking', thinking: 'The user needs the customer.', signature: 'sig_fake' } },
      { type: 'vendor', vendor: 'anthropic', data: { type: 'redacted_thinking', data: 'redacted_fake' } },
      { type: 'tool_call', id: 'toolu_1', name: 'lookup', input: { id: 'c-1' } },
    ]);
    expect(fake.bodies()[0]?.tools).toEqual([{ name: 'lookup', description: 'Looks up.', input_schema: { type: 'object' } }]);

    fake.reply({ kind: 'text', text: 'Found.' });
    await adapter.complete({
      system: '',
      messages: [
        user,
        { role: 'assistant', content: JSON.parse(JSON.stringify(first.content)) },
        { role: 'tool', content: [{ type: 'tool_result', callId: 'toolu_1', content: '{"name":"Ada"}', isError: false }] },
        { role: 'user', content: [{ type: 'text', text: 'Answer in one word.' }] },
      ],
      tools,
      maxOutputTokens: 64,
    }, ctx);
    expect(fake.bodies()[1]?.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Find c-1.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'The user needs the customer.', signature: 'sig_fake' },
          { type: 'redacted_thinking', data: 'redacted_fake' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { id: 'c-1' } },
        ],
      },
      // The API alternates the roles, so the tool results and the next user text form one message.
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '{"name":"Ada"}', is_error: false },
          { type: 'text', text: 'Answer in one word.' },
        ],
      },
    ]);
    await adapter.close();
  });

  it('drops a vendor part of a different vendor, and refuses a part in the wrong role', () => {
    const params = toParams(MODEL, {
      system: '',
      messages: [{ role: 'assistant', content: [{ type: 'vendor', vendor: 'other', data: { x: 1 } }, { type: 'text', text: 'Hi' }] }],
      maxOutputTokens: 10,
    }, true);
    expect(params.messages).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }]);
    const emptied = toParams(MODEL, {
      system: '',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'A' }] },
        { role: 'assistant', content: [{ type: 'vendor', vendor: 'other', data: {} }] },
        { role: 'user', content: [{ type: 'text', text: 'B' }] },
      ],
      maxOutputTokens: 10,
    }, true);
    expect(emptied.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }]);
    const refused = (content: Parameters<typeof toParams>[1]['messages'][number]) => () => toParams(MODEL, { system: '', messages: [content], maxOutputTokens: 10 }, true);
    const invalid = expect.objectContaining({ code: 'invalid_input' });
    expect(refused({ role: 'user', content: [{ type: 'tool_call', id: 'c', name: 'n', input: {} }] })).toThrow(invalid);
    expect(refused({ role: 'assistant', content: [{ type: 'tool_result', callId: 'c', content: '{}', isError: false }] })).toThrow(invalid);
    expect(refused({ role: 'tool', content: [{ type: 'text', text: 'x' }] })).toThrow(invalid);
    expect(refused({ role: 'user', content: [{ type: 'vendor', vendor: 'anthropic', data: { type: 'thinking', thinking: '', signature: 's' } }] })).toThrow(invalid);
    expect(refused({ role: 'assistant', content: [{ type: 'vendor', vendor: 'anthropic', data: { type: 'unknown' } }] })).toThrow(invalid);
  });

  it('maps a refusal to non_retryable with model_refused, and keeps a thinking block as a vendor part', () => {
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
      content: [{ type: 'vendor', vendor: 'anthropic', data: { type: 'thinking', thinking: '', signature: 's' } }, { type: 'text', text: 'Hi' }],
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

  it('maps a 408 reply to source_unavailable with request_timeout, so the step retries it', () => {
    const reply = APIError.generate(408, { type: 'error', error: { type: 'timeout_error', message: 'Request timeout.' } }, 'Request timeout.', new Headers());
    const error = mapError(reply, undefined);
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.reason).toBe('request_timeout');
  });
});

describe('done means 2', () => {
  it('no test calls the real vendor API', () => {
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set([new URL(fake.baseUrl).host]));
  });
});
