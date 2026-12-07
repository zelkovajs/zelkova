// Trial 0007: a prototype of the request and reply mapping of an OpenAI-compatible
// model adapter. It uses the Chat Completions API through `fetch`, with no SDK.
//
// `checks.mjs` runs it against a local fake server. `manual.mjs` runs it against a real
// runtime. #488 can copy the mapping into `packages/model-openai`. The prototype throws
// a plain `TrialError` with the code of SPECS.md, in place of `ZelkovaError` of
// `@zelkovajs/adapter-kit`, so the trial needs no package of the workspace.

/** The vendor name in a `vendor` part that this adapter writes and reads. */
export const VENDOR = 'openai';

/** The two field names that the runtimes use for the reasoning text of a message. */
export const REASONING_FIELDS = ['reasoning', 'reasoning_content'];

export class TrialError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** The headers of a request. The adapter sends no `Authorization` header without a key. */
export function headersOf(credential, idempotencyKey) {
  const headers = { 'content-type': 'application/json' };
  if (credential !== null && credential !== undefined && credential.length > 0) headers.authorization = `Bearer ${credential}`;
  if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
  return headers;
}

/** Joins a base URL and a path. `https://api.openai.com/v1` and `/models` give `https://api.openai.com/v1/models`. */
export function urlOf(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/**
 * Lists the models of the runtime with `GET /models`, and returns the entry of `model`.
 * The entry of vLLM has `max_model_len`. OpenAI and Ollama give no context size.
 */
export async function openModel({ baseUrl, model, credential, signal }) {
  const response = await send(urlOf(baseUrl, '/models'), { method: 'GET', headers: headersOf(credential), signal });
  const body = await response.json();
  // Ollama lists each model with its tag, and a call without a tag uses `:latest`.
  const ids = [model, `${model}:latest`];
  const entry = Array.isArray(body?.data) ? body.data.find((item) => ids.includes(item?.id)) : undefined;
  if (entry === undefined) {
    throw new TrialError('source_unavailable', `The runtime has no model "${model}".`, { reason: 'model_not_found' });
  }
  return entry;
}

/**
 * Builds the body of `POST /chat/completions` from a `ModelRequest`.
 * @param options.structuredOutput sends `response_format` only when it is true.
 * @param options.tokenField `max_completion_tokens` or `max_tokens`.
 */
export function toBody(model, request, { structuredOutput = true, tokenField = 'max_completion_tokens' } = {}) {
  const messages = [];
  if (request.system.length > 0) messages.push({ role: 'system', content: request.system });
  for (const message of request.messages) messages.push(...toMessages(message));
  const body = { model, messages, [tokenField]: request.maxOutputTokens };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools !== undefined && request.tools.length > 0) {
    // The adapter sends no `tool_choice`. Ollama does not support it, and `auto` is the default.
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: { type: 'object', ...stripMeta(tool.inputSchema) } },
    }));
  }
  if (request.responseSchema !== undefined && structuredOutput) {
    const schema = wrapSchema(stripMeta(request.responseSchema));
    body.response_format = { type: 'json_schema', json_schema: { name: 'response', schema, strict: isStrictSchema(schema) } };
  }
  return body;
}

/** Converts one `Message` to the messages of Chat Completions. A tool message gives one message for each result. */
function toMessages(message) {
  if (message.role === 'tool') {
    return message.content.map((part) => {
      if (part.type !== 'tool_result') throw new TrialError('invalid_input', `A tool message cannot hold the content part "${part.type}".`);
      // Chat Completions has no error flag on a tool result. The content already holds
      // `{ "error": ... }` for an error (SPECS.md, section "LLM provider", the tool loop).
      return { role: 'tool', tool_call_id: part.callId, content: part.content };
    });
  }
  if (message.role === 'user') {
    const text = message.content.map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'vendor') return '';
      throw new TrialError('invalid_input', `A user message cannot hold the content part "${part.type}".`);
    }).join('');
    return [{ role: 'user', content: text }];
  }
  const out = { role: 'assistant', content: null };
  const texts = [];
  for (const part of message.content) {
    if (part.type === 'text') texts.push(part.text);
    else if (part.type === 'tool_call') {
      (out.tool_calls ??= []).push({ id: part.id, type: 'function', function: { name: part.name, arguments: typeof part.input === 'string' ? part.input : JSON.stringify(part.input) } });
    } else if (part.type === 'vendor') {
      // The reasoning goes back in the field that it came in. A part of a different vendor gives nothing.
      if (part.vendor === VENDOR && REASONING_FIELDS.includes(part.data?.field) && typeof part.data?.text === 'string') {
        out[part.data.field] = part.data.text;
      }
    } else throw new TrialError('invalid_input', `An assistant message cannot hold the content part "${part.type}".`);
  }
  if (texts.length > 0) out.content = texts.join('');
  return [out];
}

/**
 * OpenAI needs an object at the root of a response schema. The adapter puts each other
 * schema, for example an array, into the property `value` of an object. `unwrapText`
 * takes it out of the reply.
 */
export function wrapSchema(schema) {
  if (schema.type === 'object') return schema;
  return { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false };
}

/** Takes the value out of the text of a wrapped reply. A text that is not JSON stays, so the zod check of the tool loop refuses it. */
export function unwrapText(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && 'value' in parsed ? JSON.stringify(parsed.value) : text;
  } catch {
    return text;
  }
}

/** Removes the `$schema` key that zod writes. */
function stripMeta(schema) {
  const { $schema: _omit, ...rest } = schema;
  void _omit;
  return rest;
}

/**
 * Returns true if OpenAI accepts the schema with `strict: true`. Each object must have
 * `additionalProperties: false` and must list each property in `required`. A schema
 * with an optional field then goes with `strict: false`.
 */
export function isStrictSchema(schema) {
  if (Array.isArray(schema)) return schema.every(isStrictSchema);
  if (typeof schema !== 'object' || schema === null) return true;
  if (schema.type === 'object' || schema.properties !== undefined) {
    const keys = Object.keys(schema.properties ?? {});
    const required = new Set(schema.required ?? []);
    if (schema.additionalProperties !== false) return false;
    if (!keys.every((key) => required.has(key))) return false;
  }
  return Object.values(schema).every(isStrictSchema);
}

/** Converts a reply of Chat Completions to a `ModelResponse`. */
export function toResponse(body, { wrapped = false } = {}) {
  const choice = body?.choices?.[0];
  if (choice === undefined) throw new TrialError('internal', 'The reply has no choice.');
  const message = choice.message ?? {};
  if (typeof message.refusal === 'string' && message.refusal.length > 0) {
    throw new TrialError('non_retryable', 'The model refused the request.', { reason: 'model_refused' });
  }
  const content = [];
  for (const field of REASONING_FIELDS) {
    if (typeof message[field] === 'string' && message[field].length > 0) {
      content.push({ type: 'vendor', vendor: VENDOR, data: { field, text: message[field] } });
      break;
    }
  }
  if (choice.finish_reason === 'content_filter') {
    throw new TrialError('non_retryable', 'The content filter of the runtime stopped the reply.', { reason: 'content_filtered' });
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: wrapped ? unwrapText(message.content) : message.content });
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const call of calls) {
    content.push({ type: 'tool_call', id: call.id, name: call.function?.name, input: parseArguments(call.function?.arguments) });
  }
  const usage = body.usage ?? {};
  const prompt = usage.prompt_tokens ?? 0;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    content,
    // Some runtimes give `stop` with tool calls, so the tool calls decide.
    stopReason: calls.length > 0 ? 'tool_calls' : choice.finish_reason === 'length' ? 'max_tokens' : 'end',
    // `prompt_tokens` holds the cached tokens too. The provider prices `inputTokens` at the
    // input price and `cachedInputTokens` at the cached price, so it gets the rest only.
    usage: { inputTokens: prompt - cached, outputTokens: usage.completion_tokens ?? 0, cachedInputTokens: cached },
  };
}

/** The arguments of a tool call are a JSON string. A string that is not JSON stays a string, so the tool check refuses it. */
function parseArguments(text) {
  if (typeof text !== 'string') return text ?? {};
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Sends one request to Chat Completions and returns the `ModelResponse`. */
export async function complete({ baseUrl, model, credential, request, options, signal, idempotencyKey }) {
  const body = toBody(model, request, options);
  const response = await send(urlOf(baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: headersOf(credential, idempotencyKey),
    body: JSON.stringify(body),
    signal,
  });
  const wrapped = body.response_format !== undefined && stripMeta(request.responseSchema).type !== 'object';
  return toResponse(await response.json(), { wrapped });
}

/** Calls `fetch`, and maps each failure to a `TrialError`. */
export async function send(url, init) {
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw new TrialError('cancelled', 'The model call stopped because its signal aborted.');
    throw new TrialError('source_unavailable', 'The runtime cannot be reached.', { reason: 'connection_failed', cause: String(error?.cause?.code ?? error) });
  }
  if (response.ok) return response;
  const text = await response.text();
  throw mapError(response.status, response.headers, text);
}

/** The text of an error that says the request is longer than the context of the model. */
const CONTEXT_TOO_LONG = /context_length_exceeded|maximum context length|context length|context window|too many (input )?tokens|prompt is too long/i;

/**
 * Maps an error reply to a `TrialError` with the rules of SPECS.md, section "Shipped
 * adapters", part "Model adapters". It reads the error body of OpenAI and vLLM,
 * `{ error: { message, type, code } }`, the older body of vLLM, `{ message, type, code }`,
 * and the body of Ollama, `{ error: "text" }`.
 */
export function mapError(status, headers, text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const error = typeof body?.error === 'object' && body.error !== null ? body.error : body ?? {};
  const message = typeof body?.error === 'string' ? body.error : typeof error.message === 'string' ? error.message : text.slice(0, 200);
  const vendor = { status, type: error.type ?? null, code: error.code ?? null };
  if (status === 401) return new TrialError('source_unavailable', 'The runtime rejected the API key.', { ...vendor, reason: 'credential_rejected' });
  if (status === 429 && error.code === 'insufficient_quota') {
    return new TrialError('source_unavailable', 'The account of the API key has no quota.', { ...vendor, reason: 'quota_exceeded' });
  }
  if (status === 429) {
    const retryAfter = retryAfterMs(headers);
    return new TrialError('rate_limited', 'The runtime limited the rate of calls.', { ...vendor, ...(retryAfter !== undefined ? { retryAfter } : {}) });
  }
  if (status >= 500) return new TrialError('source_unavailable', `The runtime failed with status ${status}.`, vendor);
  if (status === 413 || ((status === 400 || status === 422) && (error.code === 'context_length_exceeded' || CONTEXT_TOO_LONG.test(message)))) {
    return new TrialError('invalid_input', 'The request is longer than the context of the model.', { ...vendor, reason: 'context_too_long' });
  }
  if (status === 404) return new TrialError('not_found', `The runtime did not find the resource: ${message}`, vendor);
  if (status === 408) return new TrialError('timeout', 'The runtime did not answer in time.', vendor);
  if (status === 403) return new TrialError('source_unavailable', `The runtime refused the key for this call: ${message}`, { ...vendor, reason: 'permission_refused' });
  if (status === 400 || status === 422) return new TrialError('invalid_input', `The runtime refused the request: ${message}`, vendor);
  return new TrialError('internal', `The runtime failed with status ${status}: ${message}`, vendor);
}

/** The wait in milliseconds that the runtime asked for, from `retry-after-ms` or `retry-after`. */
export function retryAfterMs(headers) {
  const millis = headers?.get('retry-after-ms') ?? null;
  if (millis !== null && Number.isFinite(Number(millis)) && Number(millis) >= 0) return Number(millis);
  const after = headers?.get('retry-after') ?? null;
  if (after === null) return undefined;
  const seconds = Number(after);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(after);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
