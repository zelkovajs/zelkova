import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import { modelAdapterKindOf } from '@zelkovajs/adapter-kit/contracts';
import { modelAdapterConformance } from '@zelkovajs/core/testing';

import { APIError } from '@anthropic-ai/sdk';
import type Anthropic from '@anthropic-ai/sdk';

import { AnthropicModel, DEFAULT_CONTEXT_TOKENS, FALLBACK_BETA, mapError, retryAfterMs, toParams, toResponse } from '../src/index.js';
import type { AnthropicConfig } from '../src/index.js';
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
    { id: MODEL, maxInputTokens: 1_000_000, structuredOutputs: true, imageInput: true },
    { id: NO_SCHEMA_MODEL, maxInputTokens: 200_000, structuredOutputs: false, imageInput: false },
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

  it('takes the effort, the fallbacks and the fallback prices in configure', () => {
    // #region anthropic-models
    const models = {
      default: AnthropicModel.configure({
        model: 'claude-sonnet-5-5',
        credentials: 'anthropic',
        price: { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3 },
        effort: 'high',
        fallbacks: [{ model: 'claude-opus-4-8' }],
        fallbackPrices: { 'claude-opus-4-8': { inputPerMTok: 5, outputPerMTok: 25 } },
      }),
    };
    // #endregion anthropic-models
    expect(models.default.target).toBe(AnthropicModel);
    expect(models.default.config).toMatchObject({ effort: 'high', fallbacks: [{ model: 'claude-opus-4-8' }] });
  });

  it('refuses a configuration without a model ID', () => {
    expect(() => new AnthropicModel({ model: '' })).toThrow(ZelkovaError);
  });

  it('reads the context size and structured output from the Models API at open', async () => {
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl });
    expect(adapter.capabilities).toEqual({ tools: true, structuredOutput: false, contextTokens: DEFAULT_CONTEXT_TOKENS, images: false });
    await adapter.open(fake.credential);
    expect(adapter.capabilities).toEqual({ tools: true, structuredOutput: true, contextTokens: 1_000_000, images: true });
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

  it('sends the images of a user message in their place', () => {
    const content: Parameters<typeof toParams>[1]['messages'][number]['content'] = [
      { type: 'image', image: { url: 'https://example.com/cat.jpg' } },
      { type: 'image', image: { mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: 'What is this?' },
    ];
    expect(toParams(MODEL, { system: '', messages: [{ role: 'user', content }], maxOutputTokens: 10 }, true).messages).toEqual([{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'url', url: 'https://example.com/cat.jpg' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        { type: 'text', text: 'What is this?' },
      ],
    }]);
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
    expect(refused({ role: 'assistant', content: [{ type: 'image', image: { url: 'https://example.com/a.jpg' } }] })).toThrow(invalid);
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

describe('issue 750: the effort and the refusal fallback', () => {
  const ctx = () => ({ signal: new AbortController().signal, idempotencyKey: 'k' });
  const ask = { system: 'Be brief.', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hi' }] }], maxOutputTokens: 64 };
  const opened = async (config: Partial<AnthropicConfig> = {}) => {
    fake.reset();
    const adapter = new AnthropicModel({ model: MODEL, baseUrl: fake.baseUrl, ...config });
    await adapter.open(fake.credential);
    return adapter;
  };

  it('sends the same body and headers as before when the configuration has no effort and no fallbacks', async () => {
    const adapter = await opened();
    fake.reply({ kind: 'text', text: 'Hi' });
    await adapter.complete({
      ...ask,
      tools: [{ name: 'lookup', description: 'Looks up.', inputSchema: { type: 'object' } }],
      responseSchema: { type: 'object', additionalProperties: false },
    }, ctx());
    // The body that version 0.9.0 sent for this request, byte for byte.
    expect(fake.rawBodies()[0]).toBe(
      '{"model":"claude-sonnet-5-5","max_tokens":64,"messages":[{"role":"user","content":[{"type":"text","text":"Hi"}]}],"system":"Be brief.",'
      + '"tools":[{"name":"lookup","description":"Looks up.","input_schema":{"type":"object"}}],'
      + '"output_config":{"format":{"type":"json_schema","schema":{"type":"object","additionalProperties":false}}}}',
    );
    const headers = fake.headers()[0]!;
    // The header names that version 0.9.0 sent. The request has no `anthropic-beta` header.
    expect(Object.keys(headers).sort()).toEqual([
      'accept', 'accept-encoding', 'accept-language', 'anthropic-version', 'authorization', 'connection', 'content-length',
      'content-type', 'host', 'idempotency-key', 'sec-fetch-mode', 'user-agent', 'x-stainless-arch', 'x-stainless-lang',
      'x-stainless-os', 'x-stainless-package-version', 'x-stainless-retry-count', 'x-stainless-runtime',
      'x-stainless-runtime-version', 'x-stainless-timeout',
    ]);
    expect(headers['anthropic-version']).toBe('2026-10-21');
    await adapter.close();
  });

  it('sends the effort as output_config.effort, next to the format of the schema', async () => {
    const adapter = await opened({ effort: 'high' });
    fake.reply({ kind: 'text', text: 'Hi' });
    fake.reply({ kind: 'text', text: '{}' });
    await adapter.complete(ask, ctx());
    await adapter.complete({ ...ask, responseSchema: { type: 'object' } }, ctx());
    expect(fake.bodies()[0]?.output_config).toEqual({ effort: 'high' });
    expect(fake.bodies()[1]?.output_config).toEqual({ format: { type: 'json_schema', schema: { type: 'object' } }, effort: 'high' });
    expect(fake.headers()[0]?.['anthropic-beta']).toBeUndefined();
    await adapter.close();
  });

  it('sends the fallbacks with the beta header server-side-fallback-2026-07-01', async () => {
    for (const fallbacks of ['default', [{ model: 'claude-opus-4-8' }]] as const) {
      const adapter = await opened({ fallbacks: fallbacks as AnthropicConfig['fallbacks'] });
      fake.reply({ kind: 'text', text: 'Hi' });
      await adapter.complete(ask, ctx());
      expect(fake.headers()[0]?.['anthropic-beta']).toBe(FALLBACK_BETA);
      expect(fake.bodies()[0]?.fallbacks).toEqual(fallbacks);
      expect(fake.bodies()[0]).not.toHaveProperty('betas');
      await adapter.close();
    }
    expect(FALLBACK_BETA).toBe('server-side-fallback-2026-07-01');
  });

  const rescued = (content: Record<string, unknown>[], stopReason = 'end_turn') => ({
    id: 'msg_fake', type: 'message', role: 'assistant', model: 'claude-opus-4-8', content,
    stop_reason: stopReason, stop_sequence: null, stop_details: null,
    usage: {
      input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      iterations: [
        { type: 'message', input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ],
    },
  });
  const fallbackBlock = { type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-4-8' }, trigger: { type: 'refusal', category: 'cyber' } };

  it('returns the reply of the fallback model when the fallback rescues a refusal, and sends the fallback block back in its place', async () => {
    const adapter = await opened({ fallbacks: 'default' });
    fake.replyMessage(rescued([
      fallbackBlock,
      { type: 'thinking', thinking: '', signature: 'sig_fallback' },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {}, caller: { type: 'direct' } },
    ], 'tool_use'));
    const tools = [{ name: 'lookup', description: 'Looks up.', inputSchema: { type: 'object' } }];
    const first = await adapter.complete({ ...ask, tools }, ctx());
    expect(first).toEqual({
      content: [
        { type: 'vendor', vendor: 'anthropic', data: { type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-4-8' } } },
        { type: 'vendor', vendor: 'anthropic', data: { type: 'thinking', thinking: '', signature: 'sig_fallback' } },
        { type: 'tool_call', id: 'toolu_1', name: 'lookup', input: {} },
      ],
      stopReason: 'tool_calls',
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        cachedInputTokens: 0,
        servedBy: 'claude-opus-4-8',
        attempts: [
          { fallback: false, inputTokens: 12, outputTokens: 0, cachedInputTokens: 0 },
          { model: 'claude-opus-4-8', fallback: true, inputTokens: 12, outputTokens: 3, cachedInputTokens: 0 },
        ],
      },
    });

    fake.replyMessage(rescued([{ type: 'text', text: 'Found.', citations: null }]));
    const second = await adapter.complete({
      ...ask,
      tools,
      messages: [
        ...ask.messages,
        { role: 'assistant', content: first.content },
        { role: 'tool', content: [{ type: 'tool_result', callId: 'toolu_1', content: '{}', isError: false }] },
      ],
    }, ctx());
    expect(second.content).toEqual([{ type: 'text', text: 'Found.' }]);
    expect((fake.bodies()[1]?.messages as unknown[])[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-4-8' } },
        { type: 'thinking', thinking: '', signature: 'sig_fallback' },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
      ],
    });
    await adapter.close();
  });

  it('maps a refusal of the whole fallback chain to non_retryable with model_refused', async () => {
    const adapter = await opened({ fallbacks: 'default' });
    fake.replyMessage({ ...rescued([fallbackBlock], 'refusal'), stop_details: { type: 'refusal', category: 'cyber', explanation: null } });
    await expect(adapter.complete(ask, ctx())).rejects.toMatchObject({ code: 'non_retryable', details: { reason: 'model_refused', category: 'cyber' } });
    await adapter.close();
  });

  it('drops each thinking block and tool call before the last fallback block, and keeps the text', () => {
    const response = toResponse(rescued([
      { type: 'text', text: 'Part ', citations: null },
      { type: 'thinking', thinking: '', signature: 'sig_declined' },
      { type: 'tool_use', id: 'toolu_0', name: 'lookup', input: {}, caller: { type: 'direct' } },
      fallbackBlock,
      { type: 'text', text: 'whole.', citations: null },
    ]) as unknown as Anthropic.Beta.BetaMessage);
    expect(response.content).toEqual([
      { type: 'text', text: 'Part ' },
      { type: 'vendor', vendor: 'anthropic', data: { type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-4-8' } } },
      { type: 'text', text: 'whole.' },
    ]);
  });

  it('issue 752: names the fallback model of a later turn that stays on it, and counts each attempt with its cache tokens', () => {
    // A sticky turn: the API sends the request straight to the fallback model, so the reply has no fallback block.
    const sticky = toResponse({
      ...rescued([{ type: 'text', text: 'Again.', citations: null }]),
      usage: {
        input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 40, cache_creation_input_tokens: 7,
        iterations: [
          { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 40, cache_creation_input_tokens: 7 },
        ],
      },
    } as unknown as Anthropic.Beta.BetaMessage);
    expect(sticky.usage).toEqual({
      inputTokens: 12,
      outputTokens: 2,
      cachedInputTokens: 40,
      servedBy: 'claude-opus-4-8',
      attempts: [{ model: 'claude-opus-4-8', fallback: true, inputTokens: 12, outputTokens: 2, cachedInputTokens: 40 }],
    });
  });

  it('issue 752: marks an attempt of a fallback model that refused as a fallback attempt', () => {
    const chain = toResponse({
      ...rescued([
        { type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-5' } },
        { type: 'fallback', from: { model: 'claude-opus-5' }, to: { model: 'claude-opus-4-8' } },
        { type: 'text', text: 'Done.', citations: null },
      ]),
      usage: {
        input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        iterations: [
          { type: 'message', model: MODEL, input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: 'message', model: 'claude-opus-5', input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      },
    } as unknown as Anthropic.Beta.BetaMessage);
    expect(chain.usage.attempts?.map((attempt) => [attempt.model, attempt.fallback])).toEqual([
      [MODEL, false],
      ['claude-opus-5', true],
      ['claude-opus-4-8', true],
    ]);
  });

  it('issue 752: gives no servedBy and no attempts for a reply that the requested model answered', async () => {
    const adapter = await opened({ fallbacks: 'default' });
    fake.replyMessage({
      ...rescued([{ type: 'text', text: 'Hi', citations: null }]),
      model: MODEL,
      usage: {
        input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        iterations: [{ type: 'message', model: MODEL, input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
      },
    });
    expect((await adapter.complete(ask, ctx())).usage).toEqual({ inputTokens: 12, outputTokens: 3, cachedInputTokens: 0 });
    await adapter.close();
  });

  it('drops a fallback part from a request without fallbacks, because only the beta endpoint accepts it', () => {
    const fallback = { type: 'vendor' as const, vendor: 'anthropic', data: { type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-4-8' } } };
    const request = { system: '', messages: [{ role: 'assistant' as const, content: [fallback, { type: 'text' as const, text: 'Hi' }] }], maxOutputTokens: 10 };
    expect(toParams(MODEL, request, true).messages).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }]);
    expect(toParams(MODEL, request, true, { fallbacks: 'default' }).messages).toEqual([
      { role: 'assistant', content: [{ type: 'fallback', from: { model: MODEL }, to: { model: 'claude-opus-4-8' } }, { type: 'text', text: 'Hi' }] },
    ]);
  });
});

describe('done means 2', () => {
  it('no test calls the real vendor API', () => {
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set([new URL(fake.baseUrl).host]));
  });
});
