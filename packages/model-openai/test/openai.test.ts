import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import { modelAdapterKindOf } from '@zelkovajs/adapter-kit/contracts';
import type { Message, ModelRequest } from '@zelkovajs/adapter-kit/contracts';
import { modelAdapterConformance } from '@zelkovajs/core/testing';

import { DEFAULT_CONTEXT_TOKENS, isStrictSchema, OpenAIModel, retryAfterMs, toBody, toResponse } from '../src/index.js';
import { OPEN_TIMEOUT_MS } from '../src/openai.js';
import { startFakeOpenAI } from './support/fake-openai.js';
import type { FakeOpenAI, RawReply } from './support/fake-openai.js';

// The adapter sends each request through the global fetch. The test records each host,
// so the last test can show that no request left this machine.
const hosts: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  hosts.push(new URL(url).host);
  return realFetch(input, init);
};

const MODEL = 'gpt-5.5';
const VLLM_MODEL = 'Qwen/Qwen3-8B';

let fake: FakeOpenAI;
let keyless: FakeOpenAI;
const fakeProxy = {
  get credential() { return fake.credential; },
  reply: (...args: Parameters<FakeOpenAI['reply']>) => fake.reply(...args),
  received: () => fake.received(),
  closedByClient: () => fake.closedByClient(),
  reset: () => fake.reset(),
};

beforeAll(async () => {
  fake = await startFakeOpenAI([
    { id: MODEL, object: 'model', owned_by: 'system' },
    { id: VLLM_MODEL, object: 'model', owned_by: 'vllm', max_model_len: 32_768 },
  ]);
  // Ollama needs no key, and lists each model with its tag.
  keyless = await startFakeOpenAI([{ id: 'llama3.1:latest', object: 'model', owned_by: 'library' }], null);
});

afterAll(async () => {
  await fake.close();
  await keyless.close();
  globalThis.fetch = realFetch;
});

const ask: Message = { role: 'user', content: [{ type: 'text', text: 'Who is ada@example.com?' }] };
const base: ModelRequest = { system: 'You help the sales team.', messages: [ask], maxOutputTokens: 256 };
const ctx = () => ({ signal: new AbortController().signal, idempotencyKey: 'run_1:draft/turn-1' });
const options = { structuredOutput: true, tokenField: 'max_completion_tokens' as const };
const lookup = {
  name: 'lookup_customer',
  description: 'Finds a customer by email.',
  inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { email: { type: 'string' } }, required: ['email'], additionalProperties: false },
};

function chat(message: Record<string, unknown>, finish = 'stop', usage: unknown = { prompt_tokens: 20, completion_tokens: 5 }): Record<string, unknown> {
  return { choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }], ...(usage === null ? {} : { usage }) };
}

async function opened(config: Partial<ConstructorParameters<typeof OpenAIModel>[0]> = {}): Promise<OpenAIModel> {
  fake.reset();
  const adapter = new OpenAIModel({ model: MODEL, baseUrl: fake.baseUrl, ...config });
  await adapter.open(fake.credential);
  return adapter;
}

async function errorOf(reply: RawReply): Promise<ZelkovaError> {
  const adapter = await opened();
  fake.replyRaw(reply);
  const error = await adapter.complete(base, ctx()).catch((raw: unknown) => raw);
  await adapter.close();
  expect(error).toBeInstanceOf(ZelkovaError);
  return error as ZelkovaError;
}

describe('the adapter passes the model conformance suite', () => {
  describe('a model with structured output', () => {
    modelAdapterConformance(async () => new OpenAIModel({ model: MODEL, baseUrl: fake.baseUrl }), fakeProxy);
  });
  describe('a model without structured output', () => {
    modelAdapterConformance(async () => new OpenAIModel({ model: VLLM_MODEL, baseUrl: fake.baseUrl, structuredOutput: false }), fakeProxy);
  });
});

describe('the OpenAI-compatible adapter', () => {
  it('carries the kind openai and a static configure', () => {
    // #region openai-models
    const models = {
      fast: OpenAIModel.configure({
        model: 'gpt-5.5-mini',
        credentials: 'openai',
        price: { inputPerMTok: 0.25, outputPerMTok: 2, cachedInputPerMTok: 0.025 },
      }),
      local: OpenAIModel.configure({
        model: 'llama3.1',
        baseUrl: 'http://ollama.internal:11434/v1',
        contextTokens: 32_768,
        structuredOutput: false,
      }),
    };
    // #endregion openai-models
    expect(modelAdapterKindOf(OpenAIModel)).toBe('openai');
    expect(models.fast.target).toBe(OpenAIModel);
    expect(models.local.config).toEqual({ model: 'llama3.1', baseUrl: 'http://ollama.internal:11434/v1', contextTokens: 32_768, structuredOutput: false });
  });

  it('refuses a configuration without a model ID', () => {
    expect(() => new OpenAIModel({ model: '' })).toThrow(ZelkovaError);
  });

  it('fails open with credential_missing without a key and without baseUrl, and calls nothing', async () => {
    const before = hosts.length;
    const error = await new OpenAIModel({ model: MODEL }).open(null).catch((raw: unknown) => raw);
    expect(error).toMatchObject({ code: 'source_unavailable', details: { reason: 'credential_missing' } });
    expect(hosts.length).toBe(before);
  });

  it('reads max_model_len at open, and keeps the contextTokens of the configuration', async () => {
    const adapter = new OpenAIModel({ model: VLLM_MODEL, baseUrl: fake.baseUrl });
    expect(adapter.capabilities).toEqual({ tools: true, structuredOutput: true, contextTokens: DEFAULT_CONTEXT_TOKENS, images: true });
    await adapter.open(fake.credential);
    expect(adapter.capabilities.contextTokens).toBe(32_768);
    const set = new OpenAIModel({ model: VLLM_MODEL, baseUrl: fake.baseUrl, contextTokens: 8_192, tools: false, images: false });
    await set.open(fake.credential);
    expect(set.capabilities).toEqual({ tools: false, structuredOutput: true, contextTokens: 8_192, images: false });
    expect(fake.headers().at(-1)?.authorization).toBe(`Bearer ${fake.credential}`);
  });

  it('fails open with source_unavailable and model_not_found for an unknown model', async () => {
    const error = await new OpenAIModel({ model: 'gpt-nope', baseUrl: fake.baseUrl }).open(fake.credential).catch((raw: unknown) => raw);
    expect(error).toMatchObject({ code: 'source_unavailable', details: { reason: 'model_not_found' } });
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
      const open = new OpenAIModel({ model: MODEL, baseUrl: 'http://127.0.0.1:9/v1' }).open('sk-test-key').catch((raw: unknown) => raw).finally(() => {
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

  it('fails open with source_unavailable and credential_rejected for a wrong key', async () => {
    const error = await new OpenAIModel({ model: MODEL, baseUrl: fake.baseUrl }).open('sk-wrong').catch((raw: unknown) => raw);
    expect(error).toMatchObject({ code: 'source_unavailable', details: { reason: 'credential_rejected' } });
  });

  it('opens a runtime without a key, finds llama3.1:latest for llama3.1, and sends no Authorization header', async () => {
    keyless.reset();
    // A final slash in baseUrl has no effect.
    const adapter = new OpenAIModel({ model: 'llama3.1', baseUrl: `${keyless.baseUrl}/` });
    await adapter.open(null);
    keyless.reply({ kind: 'text', text: 'Hi' });
    await adapter.complete(base, ctx());
    expect(keyless.headers().map((h) => h.authorization)).toEqual([undefined, undefined]);
    expect(keyless.headers()[1]?.['idempotency-key']).toBe('run_1:draft/turn-1');
    expect(keyless.bodies()[0]?.model).toBe('llama3.1');
  });

  it('fails a call with source_unavailable before open', async () => {
    const adapter = new OpenAIModel({ model: MODEL, baseUrl: fake.baseUrl });
    await expect(adapter.complete(base, ctx())).rejects.toMatchObject({ code: 'source_unavailable' });
  });

  it('sends the tool as a function with no $schema and no tool_choice, and the system prompt first', async () => {
    const adapter = await opened();
    fake.replyRaw({ status: 200, body: chat({ content: 'Hi' }) });
    await adapter.complete({ ...base, tools: [lookup], temperature: 0.2 }, ctx());
    const [body] = fake.bodies();
    expect(body?.tools).toEqual([{ type: 'function', function: { name: 'lookup_customer', description: 'Finds a customer by email.', parameters: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'], additionalProperties: false } } }]);
    expect(body).not.toHaveProperty('tool_choice');
    expect(body?.temperature).toBe(0.2);
    expect((body?.messages as Array<{ role: string }>).map((m) => m.role)).toEqual(['system', 'user']);
    await adapter.close();
  });

  it('sends max_tokens with tokenField max_tokens, and no temperature when the request has none', () => {
    const body = toBody(MODEL, base, { structuredOutput: true, tokenField: 'max_tokens' });
    expect(body.max_tokens).toBe(256);
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  // The fake runs on 127.0.0.1. For the OpenAI API, each test points the adapter at the
  // fake after the constructor, so the request does not leave this machine.
  it.each([
    ['no baseUrl', {}, 'max_completion_tokens'],
    ['the OpenAI baseUrl', { baseUrl: 'https://api.openai.com/v1/' }, 'max_completion_tokens'],
    ['a different baseUrl, such as Ollama or vLLM', { baseUrl: 'http://ollama.internal:11434/v1' }, 'max_tokens'],
    ['no baseUrl and tokenField max_tokens', { tokenField: 'max_tokens' }, 'max_tokens'],
    ['a different baseUrl and tokenField max_completion_tokens', { baseUrl: 'http://ollama.internal:11434/v1', tokenField: 'max_completion_tokens' }, 'max_completion_tokens'],
  ] as const)('sends the output limit for %s in the field $2', async (_name, config, field) => {
    fake.reset();
    const adapter = new OpenAIModel({ model: MODEL, ...config });
    Object.assign(adapter, { baseUrl: fake.baseUrl });
    await adapter.open(fake.credential);
    fake.reply({ kind: 'text', text: 'Hi' });
    await adapter.complete(base, ctx());
    const [body] = fake.bodies();
    expect(body?.[field]).toBe(256);
    expect(Object.keys(body ?? {}).filter((key) => key.startsWith('max_'))).toEqual([field]);
    await adapter.close();
  });

  it('an optional field goes with strict false, and an array root goes inside value', async () => {
    const optional = { type: 'object', properties: { name: { type: 'string' }, note: { type: 'string' } }, required: ['name'], additionalProperties: false };
    expect(toBody(MODEL, { ...base, responseSchema: optional }, options).response_format?.json_schema.strict).toBe(false);
    const strict = { $schema: 'x', type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false };
    expect(toBody(MODEL, { ...base, responseSchema: strict }, options).response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false }, strict: true },
    });
    expect(isStrictSchema({ type: 'object', properties: { a: { type: 'object', properties: {} } }, required: ['a'], additionalProperties: false })).toBe(false);
    // OpenAI, Ollama and vLLM accepted minLength and default in strict mode (#562).
    const named = (keywords: object) => ({ type: 'object', properties: { name: { type: 'string', ...keywords } }, required: ['name'], additionalProperties: false });
    expect(isStrictSchema(named({ minLength: 1 }))).toBe(true);
    expect(isStrictSchema(named({ default: 'Ada' }))).toBe(true);
    expect(isStrictSchema(named({ minLength: 1, default: 'Ada' }))).toBe(true);
    // The list keeps each keyword that no run tested, for example maxLength from z.string().max(10).
    expect(isStrictSchema(named({ maxLength: 10 }))).toBe(false);

    const list = { type: 'array', items: { type: 'string' } };
    const adapter = await opened();
    fake.replyRaw({ status: 200, body: chat({ content: '{"value":["Ada","Grace"]}' }) });
    const response = await adapter.complete({ ...base, responseSchema: list }, ctx());
    expect((fake.bodies()[0]?.response_format as { json_schema: unknown }).json_schema).toEqual({
      name: 'response',
      schema: { type: 'object', properties: { value: list }, required: ['value'], additionalProperties: false },
      strict: true,
    });
    expect(response.content).toEqual([{ type: 'text', text: '["Ada","Grace"]' }]);
    await adapter.close();
  });

  it('sends no response_format with structuredOutput false', () => {
    expect(toBody(MODEL, { ...base, responseSchema: { type: 'object' } }, { ...options, structuredOutput: false })).not.toHaveProperty('response_format');
  });

  it('inputTokens excludes cached_tokens', () => {
    const usage = (raw: unknown) => toResponse(chat({ content: 'Hi' }, 'stop', raw)).usage;
    expect(usage({ prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } })).toEqual({ inputTokens: 40, outputTokens: 7, cachedInputTokens: 60 });
    // vLLM without --enable-prompt-tokens-details gives null.
    expect(usage({ prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: null })).toEqual({ inputTokens: 12, outputTokens: 3, cachedInputTokens: 0 });
    expect(usage(null)).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
  });

  it('429 with insufficient_quota is source_unavailable with quota_exceeded', async () => {
    const error = await errorOf({ status: 429, body: { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } } });
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.reason).toBe('quota_exceeded');
  });

  it.each([
    ['429 with retry-after in seconds', { status: 429, body: { error: { message: 'Slow down.' } }, headers: { 'retry-after': '2' } }, 'rate_limited', undefined],
    ['vLLM 400 "maximum context length"', { status: 400, body: { error: { message: "This model's maximum context length is 4096 tokens.", type: 'BadRequestError', code: 400 } } }, 'invalid_input', 'context_too_long'],
    ['the older vLLM body', { status: 400, body: { object: 'error', message: "This model's maximum context length is 4096 tokens.", type: 'BadRequestError', code: 400 } }, 'invalid_input', 'context_too_long'],
    ['Ollama { error: "text" }', { status: 400, body: { error: 'registry.ollama.ai/library/gemma3:1b does not support tools' } }, 'invalid_input', undefined],
    ['404 for an unknown model', { status: 404, body: { error: { message: 'The model `nope` does not exist.', code: 'model_not_found' } } }, 'not_found', undefined],
    ['403', { status: 403, body: { error: { message: 'The project has no access to the model.' } } }, 'source_unavailable', 'permission_refused'],
    ['408', { status: 408, body: { error: { message: 'Request timeout.' } } }, 'source_unavailable', 'request_timeout'],
    ['413', { status: 413, body: 'Request Entity Too Large' }, 'invalid_input', 'context_too_long'],
    ['422 without a context message', { status: 422, body: { error: { message: 'temperature is not supported with this model.' } } }, 'invalid_input', undefined],
    ['a 200 reply that is not JSON', { status: 200, body: '<html>proxy</html>' }, 'internal', undefined],
    ['a refusal of the model', { status: 200, body: chat({ content: null, refusal: 'I cannot help with that.' }) }, 'non_retryable', 'model_refused'],
    ['finish_reason content_filter', { status: 200, body: chat({ content: '' }, 'content_filter') }, 'non_retryable', 'content_filtered'],
  ] as Array<[string, RawReply, string, string | undefined]>)('maps %s', async (_name, reply, code, reason) => {
    const error = await errorOf(reply);
    expect(error.code).toBe(code);
    if (reason !== undefined) expect(error.details?.reason).toBe(reason);
    if (reply.headers?.['retry-after'] === '2') expect(error.details?.retryAfter).toBe(2_000);
  });

  it('maps a refused connection to source_unavailable with connection_failed', async () => {
    const adapter = await opened();
    // Port 9 (discard) has no listener on this machine.
    Object.assign(adapter, { baseUrl: 'http://127.0.0.1:9/v1' });
    const error = await adapter.complete(base, ctx()).catch((raw: unknown) => raw);
    expect(error).toMatchObject({ code: 'source_unavailable', details: { reason: 'connection_failed' } });
  });

  it('does not retry a failed call itself', async () => {
    const adapter = await opened();
    fake.reply({ kind: 'overloaded' });
    fake.reply({ kind: 'text', text: 'Hi' });
    await expect(adapter.complete(base, ctx())).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(fake.received()).toHaveLength(1);
    await adapter.close();
  });

  it('gives the stop reason tool_calls for a tool call with finish_reason stop, and keeps arguments that are not JSON', () => {
    const call = (args: string) => chat({ content: '', tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'lookup_customer', arguments: args } }] });
    expect(toResponse(call('{"email":"ada@example.com"}'))).toMatchObject({
      stopReason: 'tool_calls',
      content: [{ type: 'tool_call', id: 'call_x', name: 'lookup_customer', input: { email: 'ada@example.com' } }],
    });
    const broken = toResponse(call('{"email": '));
    expect(broken.content).toEqual([{ type: 'tool_call', id: 'call_x', name: 'lookup_customer', input: '{"email": ' }]);
    const back = toBody(MODEL, { ...base, messages: [ask, { role: 'assistant', content: broken.content }] }, options).messages[2];
    expect(back).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'lookup_customer', arguments: '{"email": ' } }] });
  });

  it.each(['reasoning', 'reasoning_content'])('the field %s goes back in the same field in the next turn', async (field) => {
    const adapter = await opened();
    fake.replyRaw({ status: 200, body: chat({ content: null, [field]: 'The user wants a lookup.', tool_calls: [{ id: 'call_r', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }] }, 'tool_calls') });
    const first = await adapter.complete({ ...base, tools: [lookup] }, ctx());
    expect(first.content[0]).toEqual({ type: 'vendor', vendor: 'openai', data: { field, text: 'The user wants a lookup.' } });
    fake.reply({ kind: 'text', text: 'Done.' });
    await adapter.complete({
      ...base,
      tools: [lookup],
      messages: [ask, { role: 'assistant', content: JSON.parse(JSON.stringify(first.content)) }, { role: 'tool', content: [{ type: 'tool_result', callId: 'call_r', content: '{}', isError: false }] }],
    }, ctx());
    const messages = fake.bodies()[1]?.messages as Array<Record<string, unknown>>;
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: null,
      [field]: 'The user wants a lookup.',
      tool_calls: [{ id: 'call_r', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }],
    });
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_r', content: '{}' });
    await adapter.close();
  });

  it('sends the images of a user message in their place', () => {
    const content: Message['content'] = [
      { type: 'image', image: { url: 'https://example.com/cat.jpg' } },
      { type: 'image', image: { mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: 'What is this?' },
    ];
    expect(toBody(MODEL, { ...base, system: '', messages: [{ role: 'user', content }] }, options).messages).toEqual([{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'https://example.com/cat.jpg' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        { type: 'text', text: 'What is this?' },
      ],
    }]);
  });

  it('drops a vendor part of a different vendor, and refuses a part in the wrong role', () => {
    const messages = toBody(MODEL, {
      ...base,
      messages: [
        ask,
        { role: 'assistant', content: [{ type: 'vendor', vendor: 'anthropic', data: { type: 'thinking' } }, { type: 'text', text: 'Hi' }] },
        { role: 'assistant', content: [{ type: 'vendor', vendor: 'anthropic', data: {} }] },
      ],
    }, options).messages;
    expect(messages.slice(2)).toEqual([{ role: 'assistant', content: 'Hi' }]);
    const refused = (message: Message) => () => toBody(MODEL, { ...base, messages: [message] }, options);
    const invalid = expect.objectContaining({ code: 'invalid_input' });
    expect(refused({ role: 'user', content: [{ type: 'tool_call', id: 'c', name: 'n', input: {} }] })).toThrow(invalid);
    expect(refused({ role: 'assistant', content: [{ type: 'tool_result', callId: 'c', content: '{}', isError: false }] })).toThrow(invalid);
    expect(refused({ role: 'tool', content: [{ type: 'text', text: 'x' }] })).toThrow(invalid);
    expect(refused({ role: 'assistant', content: [{ type: 'image', image: { url: 'https://example.com/a.jpg' } }] })).toThrow(invalid);
    expect(refused({ role: 'assistant', content: [{ type: 'vendor', vendor: 'openai', data: { field: 'other', text: 'x' } }] })).toThrow(invalid);
  });

  it('reads the retry delay from retry-after-ms, retry-after seconds and retry-after dates', () => {
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '1500' }))).toBe(1_500);
    expect(retryAfterMs(new Headers({ 'retry-after': '3' }))).toBe(3_000);
    const fromDate = retryAfterMs(new Headers({ 'retry-after': new Date(Date.now() + 10_000).toUTCString() }));
    expect(fromDate).toBeGreaterThan(5_000);
    expect(fromDate).toBeLessThanOrEqual(10_000);
    expect(retryAfterMs(new Headers())).toBeUndefined();
  });
});

describe('no real runtime', () => {
  it('no test calls a real API', () => {
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set([new URL(fake.baseUrl).host, new URL(keyless.baseUrl).host, '127.0.0.1:9']));
  });
});
