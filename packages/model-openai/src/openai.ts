import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type {
  AdapterCallContext,
  ConfigurableModel,
  ContentPart,
  Message,
  ModelAdapter,
  ModelConfig,
  ModelRequest,
  ModelResponse,
} from '@zelkovajs/adapter-kit/contracts';

// The model adapter for OpenAI-compatible APIs. Decision record 0007 states the trial. The adapter calls Chat
// Completions with `fetch`, so it has no SDK.
//
// The reasoning text of a reply goes into a `vendor` part with the vendor `openai`.
// The tool loop sends each such part back in the next request.

/** The configuration of a model of the OpenAI API or of a runtime that copies it. */
export interface OpenAIConfig extends ModelConfig {
  /** The model ID of the runtime, for example `gpt-5.5` or `llama3.1`. */
  model: string;
  /** The base URL with the `/v1` part. The default is `https://api.openai.com/v1`. */
  baseUrl?: string;
  /** Whether the model supports tool calls. Default true. */
  tools?: boolean;
  /** Whether the model supports `response_format: json_schema`. Default true. */
  structuredOutput?: boolean;
  /** Whether the model reads images. Default true. */
  images?: boolean;
  /** The context size in tokens. Default: `max_model_len` of `GET /models`, else 128,000. */
  contextTokens?: number;
  /**
   * The name of the field of the output limit. The default is `max_completion_tokens` for
   * the OpenAI API, and `max_tokens` for each other `baseUrl`.
   */
  tokenField?: 'max_completion_tokens' | 'max_tokens';
}

/** The base URL of the OpenAI API. */
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** The origin of the OpenAI API. */
const OPENAI_ORIGIN = 'https://api.openai.com';

/**
 * The longest time of `open`. An open reads only the model list. A runtime that gives no
 * answer otherwise holds the open until the timeouts of `fetch` (#705).
 */
export const OPEN_TIMEOUT_MS = 30_000;

/** The context size when the configuration and the runtime give none. */
export const DEFAULT_CONTEXT_TOKENS = 128_000;

/** The vendor name in a `vendor` part that this adapter writes and reads. */
export const VENDOR = 'openai';

/** The two field names that the runtimes use for the reasoning text of a message. */
const REASONING_FIELDS = ['reasoning', 'reasoning_content'] as const;
type ReasoningField = (typeof REASONING_FIELDS)[number];

/** One message of Chat Completions. */
type ChatMessage = Record<string, unknown> & { role: string };

/** The body of `POST /chat/completions` that this adapter sends. */
export interface ChatBody {
  model: string;
  messages: ChatMessage[];
  max_completion_tokens?: number;
  max_tokens?: number;
  temperature?: number;
  tools?: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
  response_format?: { type: 'json_schema'; json_schema: { name: string; schema: Record<string, unknown>; strict: boolean } };
}

/**
 * The model adapter for the OpenAI Chat Completions API. It also serves the
 * self-hosted runtimes that copy that API, such as Ollama and vLLM.
 */
@ModelAdapterKind({ kind: 'openai' })
export class OpenAIModel implements ModelAdapter {
  declare static configure: ConfigurableModel<OpenAIConfig>['configure'];

  capabilities: ModelAdapter['capabilities'];
  private readonly baseUrl: string;
  private readonly tokenField: 'max_completion_tokens' | 'max_tokens';
  private credential: string | null = null;
  private opened = false;

  constructor(readonly config: OpenAIConfig) {
    if (typeof config?.model !== 'string' || config.model.length === 0) {
      throw new ZelkovaError('invalid_input', 'The OpenAI-compatible model has no model ID in its configuration.');
    }
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    // OpenAI refuses `max_tokens` for a reasoning model. Ollama ignores `max_completion_tokens`.
    this.tokenField = config.tokenField ?? (originOf(this.baseUrl) === OPENAI_ORIGIN ? 'max_completion_tokens' : 'max_tokens');
    this.capabilities = {
      tools: config.tools ?? true,
      structuredOutput: config.structuredOutput ?? true,
      contextTokens: config.contextTokens ?? DEFAULT_CONTEXT_TOKENS,
      images: config.images ?? true,
    };
  }

  /**
   * Opens the adapter. It reads the model from `GET /models`, so a rejected key or an
   * unknown model fails here and not at the first call. The open ends within `OPEN_TIMEOUT_MS`.
   * @throws {ZelkovaError} `source_unavailable` for each failure, with the reason `timeout`
   *   after `OPEN_TIMEOUT_MS`. The model is then unavailable.
   */
  async open(credential: string | null): Promise<void> {
    const key = credential !== null && credential.length > 0 ? credential : null;
    // OpenAI needs a key. Many self-hosted runtimes need none, so only the default URL needs one.
    if (key === null && this.config.baseUrl === undefined) {
      throw new ZelkovaError('source_unavailable', 'The OpenAI model has no API key.', { reason: 'credential_missing' });
    }
    const limit = new AbortController();
    const timer = setTimeout(() => {
      limit.abort(new ZelkovaError('source_unavailable', `The runtime did not answer in ${OPEN_TIMEOUT_MS / 1000} seconds.`, { reason: 'timeout' }));
    }, OPEN_TIMEOUT_MS);
    let entry: Record<string, unknown>;
    try {
      const response = await send(`${this.baseUrl}/models`, { method: 'GET', headers: headersOf(key, undefined), signal: limit.signal }, limit.signal);
      entry = findModel(await readJson(response), this.config.model);
    } catch (error) {
      const mapped = mapError(error, limit.signal);
      if (mapped.code === 'source_unavailable') throw mapped;
      throw new ZelkovaError('source_unavailable', `The model "${this.config.model}" did not open: ${mapped.message}`, {
        ...mapped.details,
        reason: mapped.details?.reason ?? mapped.code,
      }, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    const length = entry.max_model_len;
    if (this.config.contextTokens === undefined && typeof length === 'number' && Number.isInteger(length) && length > 0) {
      this.capabilities = { ...this.capabilities, contextTokens: length };
    }
    this.credential = key;
    this.opened = true;
  }

  async close(): Promise<void> {
    this.opened = false;
    this.credential = null;
  }

  /**
   * Sends one request to Chat Completions.
   * @throws {ZelkovaError} with the code of `mapError`. An aborted
   *   signal rejects with the reason of the signal, or with `cancelled`.
   */
  async complete(request: ModelRequest, ctx: AdapterCallContext): Promise<ModelResponse> {
    if (!this.opened) {
      throw new ZelkovaError('source_unavailable', `The model "${this.config.model}" is not open.`);
    }
    if (ctx.signal.aborted) throw abortReason(ctx.signal);
    const body = toBody(this.config.model, request, {
      structuredOutput: this.capabilities.structuredOutput,
      tokenField: this.tokenField,
    });
    const wrapped = body.response_format !== undefined && stripMeta(request.responseSchema ?? {}).type !== 'object';
    try {
      const response = await send(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: headersOf(this.credential, ctx.idempotencyKey),
        body: JSON.stringify(body),
        signal: ctx.signal,
      }, ctx.signal);
      return toResponse(await readJson(response), { wrapped });
    } catch (error) {
      throw mapError(error, ctx.signal);
    }
  }
}

/** The origin of a URL, or null for a URL that is not valid. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** The headers of a request. Without a key, the adapter sends no `Authorization` header. */
function headersOf(credential: string | null, idempotencyKey: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (credential !== null) headers.authorization = `Bearer ${credential}`;
  if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
  return headers;
}

/**
 * Finds the entry of the model in the reply of `GET /models`. Ollama lists each model
 * with its tag, and a call without a tag uses `:latest`.
 * @throws {ZelkovaError} `source_unavailable` with `model_not_found` if the list has no entry.
 */
function findModel(body: unknown, model: string): Record<string, unknown> {
  const data = (body as { data?: unknown } | null)?.data;
  const ids = [model, `${model}:latest`];
  const entry = Array.isArray(data)
    ? (data as unknown[]).find((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && ids.includes((item as { id?: unknown }).id as string))
    : undefined;
  if (entry === undefined) {
    throw new ZelkovaError('source_unavailable', `The runtime has no model "${model}".`, { reason: 'model_not_found' });
  }
  return entry;
}

/**
 * Builds the body of `POST /chat/completions` from a `ModelRequest`.
 * @throws {ZelkovaError} `invalid_input` if a part cannot be in a message of its role.
 */
export function toBody(
  model: string,
  request: ModelRequest,
  options: { structuredOutput: boolean; tokenField: 'max_completion_tokens' | 'max_tokens' },
): ChatBody {
  const messages: ChatMessage[] = [];
  if (request.system.length > 0) messages.push({ role: 'system', content: request.system });
  for (const message of request.messages) messages.push(...toMessages(message));
  const body: ChatBody = { model, messages, [options.tokenField]: request.maxOutputTokens };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools !== undefined && request.tools.length > 0) {
    // The adapter sends no `tool_choice`. Ollama does not support it, and `auto` is the default.
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: { type: 'object', ...stripMeta(tool.inputSchema) } },
    }));
  }
  if (request.responseSchema !== undefined && options.structuredOutput) {
    const schema = wrapSchema(stripMeta(request.responseSchema));
    body.response_format = { type: 'json_schema', json_schema: { name: 'response', schema, strict: isStrictSchema(schema) } };
  }
  return body;
}

/** Converts one `Message` to the messages of Chat Completions. A tool message gives one message for each result. */
function toMessages(message: Message): ChatMessage[] {
  if (message.role === 'tool') {
    return message.content.map((part) => {
      if (part.type !== 'tool_result') throw wrongPart(message.role, part);
      // Chat Completions has no error flag on a tool result. The content already holds
      // `{ "error": ... }` for an error (the tool loop of the LLM provider).
      return { role: 'tool', tool_call_id: part.callId, content: part.content };
    });
  }
  if (message.role === 'user') {
    const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
    for (const part of message.content) {
      if (part.type === 'text') parts.push({ type: 'text', text: part.text });
      else if (part.type === 'image') parts.push({ type: 'image_url', image_url: { url: 'url' in part.image ? part.image.url : `data:${part.image.mediaType};base64,${part.image.data}` } });
      else if (part.type !== 'vendor') throw wrongPart(message.role, part);
    }
    // Some runtimes accept only a string, so a message without an image stays a string.
    if (parts.every((part) => part.type === 'text')) return [{ role: 'user', content: parts.map((part) => part.text).join('') }];
    return [{ role: 'user', content: parts }];
  }
  const out: ChatMessage = { role: 'assistant', content: null };
  const texts: string[] = [];
  const calls: unknown[] = [];
  for (const part of message.content) {
    if (part.type === 'text') texts.push(part.text);
    else if (part.type === 'tool_call') {
      const args = typeof part.input === 'string' ? part.input : JSON.stringify(part.input);
      calls.push({ id: part.id, type: 'function', function: { name: part.name, arguments: args } });
    } else if (part.type === 'vendor') {
      // The reasoning goes back in the field that it came in. A part of a different vendor gives nothing.
      const reasoning = reasoningOf(part);
      if (reasoning !== undefined) out[reasoning.field] = reasoning.text;
    } else throw wrongPart(message.role, part);
  }
  if (texts.length > 0) out.content = texts.join('');
  if (calls.length > 0) out.tool_calls = calls;
  // A message with only a vendor part of a different vendor has nothing to send.
  if (Object.keys(out).length === 2 && out.content === null) return [];
  return [out];
}

function reasoningOf(part: Extract<ContentPart, { type: 'vendor' }>): { field: ReasoningField; text: string } | undefined {
  if (part.vendor !== VENDOR) return undefined;
  const data = part.data as { field?: unknown; text?: unknown } | null;
  if (typeof data?.text !== 'string' || !REASONING_FIELDS.includes(data.field as ReasoningField)) {
    throw new ZelkovaError('invalid_input', 'A vendor part of the vendor "openai" holds no reasoning text.');
  }
  return { field: data.field as ReasoningField, text: data.text };
}

function wrongPart(role: Message['role'], part: ContentPart): ZelkovaError {
  return new ZelkovaError('invalid_input', `A ${role} message cannot hold the content part "${part.type}".`);
}

/** Removes the `$schema` key that zod writes. The API reads only the schema itself. */
function stripMeta(schema: object): Record<string, unknown> {
  const { $schema: _omit, ...rest } = schema as Record<string, unknown>;
  void _omit;
  return rest;
}

/**
 * OpenAI needs an object at the root of a response schema. The adapter puts each other
 * schema, for example an array, into the property `value` of an object. `unwrapText`
 * takes it out of the reply.
 */
export function wrapSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema.type === 'object') return schema;
  return { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false };
}

/** Takes the value out of the text of a wrapped reply. A text that is not JSON stays, so the zod check of the tool loop refuses it. */
function unwrapText(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && 'value' in parsed ? JSON.stringify(parsed.value) : text;
  } catch {
    return text;
  }
}

/**
 * The JSON Schema keywords that OpenAI possibly refuses in strict mode. zod writes some
 * of them, for example `maxLength` for `z.string().max(10)`. OpenAI, Ollama and vLLM
 * accepted `minLength` and `default` in strict mode, so the list does not hold them
 * (#562). No run tested the other keywords.
 */
const NOT_STRICT_KEYWORDS = new Set([
  'maxLength', 'patternProperties', 'unevaluatedProperties', 'propertyNames', 'minProperties',
  'maxProperties', 'unevaluatedItems', 'contains', 'minContains', 'maxContains', 'uniqueItems', 'allOf', 'not', 'if',
  'then', 'else', 'dependentRequired', 'dependentSchemas',
]);

/**
 * Returns true if OpenAI accepts the schema with `strict: true`. Each object must have
 * `additionalProperties: false` and must list each property in `required`. No part
 * can use a keyword that strict mode refuses. Each other schema goes with `strict: false`.
 * A property with the name of such a keyword also gives false, which is safe.
 */
export function isStrictSchema(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.every(isStrictSchema);
  if (typeof schema !== 'object' || schema === null) return true;
  if (Object.keys(schema).some((key) => NOT_STRICT_KEYWORDS.has(key))) return false;
  const node = schema as { type?: unknown; properties?: Record<string, unknown>; required?: unknown; additionalProperties?: unknown };
  if (node.type === 'object' || node.properties !== undefined) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    if (node.additionalProperties !== false) return false;
    if (!Object.keys(node.properties ?? {}).every((key) => required.has(key))) return false;
  }
  return Object.values(schema).every(isStrictSchema);
}

interface ChatReply {
  choices?: Array<{
    message?: Record<string, unknown> & { content?: unknown; refusal?: unknown; tool_calls?: unknown };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number | null } | null } | null;
}

/**
 * Converts a reply of Chat Completions to a `ModelResponse`.
 * @param options.wrapped true if the request put the response schema into the property `value`.
 * @throws {ZelkovaError} `non_retryable` for a refusal or a reply that a content filter stopped.
 */
export function toResponse(body: unknown, options: { wrapped: boolean } = { wrapped: false }): ModelResponse {
  const reply = body as ChatReply | null;
  const choice = reply?.choices?.[0];
  if (choice === undefined) throw new ZelkovaError('internal', 'The reply of the runtime has no choice.');
  const message = choice.message ?? {};
  if (typeof message.refusal === 'string' && message.refusal.length > 0) {
    throw new ZelkovaError('non_retryable', 'The model refused the request.', { reason: 'model_refused' });
  }
  if (choice.finish_reason === 'content_filter') {
    throw new ZelkovaError('non_retryable', 'The content filter of the runtime stopped the reply.', { reason: 'content_filtered' });
  }
  const content: ContentPart[] = [];
  for (const field of REASONING_FIELDS) {
    const text = message[field];
    if (typeof text === 'string' && text.length > 0) {
      content.push({ type: 'vendor', vendor: VENDOR, data: { field, text } });
      break;
    }
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: options.wrapped ? unwrapText(message.content) : message.content });
  }
  const calls = Array.isArray(message.tool_calls) ? (message.tool_calls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>) : [];
  for (const call of calls) {
    content.push({ type: 'tool_call', id: String(call.id ?? ''), name: String(call.function?.name ?? ''), input: parseArguments(call.function?.arguments) });
  }
  const usage = reply?.usage ?? {};
  const prompt = usage.prompt_tokens ?? 0;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    content,
    // Some runtimes give `stop` with tool calls, so the tool calls decide.
    stopReason: calls.length > 0 ? 'tool_calls' : choice.finish_reason === 'length' ? 'max_tokens' : 'end',
    // `prompt_tokens` holds the cached tokens too. The provider prices `inputTokens` at the
    // input price and `cachedInputTokens` at the cached price, so it gets the rest only.
    usage: { inputTokens: Math.max(0, prompt - cached), outputTokens: usage.completion_tokens ?? 0, cachedInputTokens: cached },
  };
}

/** The arguments of a tool call are a JSON string. A string that is not JSON stays a string, so the tool check refuses it. */
function parseArguments(text: unknown): unknown {
  if (typeof text !== 'string') return text ?? {};
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** An error reply of the runtime, before `mapError` maps it. */
class HttpError extends Error {
  constructor(readonly status: number, readonly headers: Headers, readonly text: string) {
    super(`The runtime answered with status ${status}.`);
  }
}

/** Calls `fetch`. A reply that is not `2xx` throws an `HttpError`. */
async function send(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'error' });
  } catch (error) {
    if (signal?.aborted === true) throw abortReason(signal);
    throw new ZelkovaError('source_unavailable', 'The runtime cannot be reached.', { reason: 'connection_failed' }, { cause: error });
  }
  if (response.ok) return response;
  throw new HttpError(response.status, response.headers, await response.text());
}

/** Reads the JSON body of a reply. */
async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ZelkovaError('internal', 'The reply of the runtime is not JSON.', { status: response.status }, { cause: error });
  }
}

/** The text of an error that says the request is longer than the context of the model. */
const CONTEXT_TOO_LONG = /context_length_exceeded|maximum context length|context length|context window|too many (input )?tokens|prompt is too long/i;

/**
 * Maps a failure to a `ZelkovaError`. It reads the error body of OpenAI and vLLM,
 * `{ error: { message, type, code } }`, the older body of vLLM, `{ object: 'error',
 * message, type, code }`, and the body of Ollama, `{ error: "<text>" }`.
 */
export function mapError(error: unknown, signal: AbortSignal | undefined): ZelkovaError {
  if (signal?.aborted === true) return abortReason(signal);
  if (error instanceof ZelkovaError) return error;
  if (!(error instanceof HttpError)) {
    return new ZelkovaError('internal', error instanceof Error ? error.message : String(error), undefined, { cause: error });
  }
  return mapStatus(error.status, error.headers, error.text);
}

/** Maps a status, its headers and its body text to a `ZelkovaError`. */
export function mapStatus(status: number, headers: Headers, text: string): ZelkovaError {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const outer = (typeof body === 'object' && body !== null ? body : {}) as { error?: unknown; message?: unknown; type?: unknown; code?: unknown };
  const inner = (typeof outer.error === 'object' && outer.error !== null ? outer.error : outer) as { message?: unknown; type?: unknown; code?: unknown };
  const message = typeof outer.error === 'string' ? outer.error : typeof inner.message === 'string' ? inner.message : text.slice(0, 200);
  const code = typeof inner.code === 'string' || typeof inner.code === 'number' ? inner.code : null;
  const vendor = { status, type: typeof inner.type === 'string' ? inner.type : null, code };
  if (status === 401) {
    return new ZelkovaError('source_unavailable', 'The runtime rejected the API key.', { ...vendor, reason: 'credential_rejected' });
  }
  if (status === 429 && code === 'insufficient_quota') {
    // The account has no credit. A retry does not help, so this is not a rate limit.
    return new ZelkovaError('source_unavailable', 'The account of the API key has no quota.', { ...vendor, reason: 'quota_exceeded' });
  }
  if (status === 429) {
    const retryAfter = retryAfterMs(headers);
    return new ZelkovaError('rate_limited', 'The runtime limited the rate of calls.', { ...vendor, ...(retryAfter !== undefined ? { retryAfter } : {}) });
  }
  if (status >= 500) return new ZelkovaError('source_unavailable', `The runtime failed with status ${status}.`, vendor);
  if (status === 413 || ((status === 400 || status === 422) && (code === 'context_length_exceeded' || CONTEXT_TOO_LONG.test(message)))) {
    return new ZelkovaError('invalid_input', 'The request is longer than the context of the model.', { ...vendor, reason: 'context_too_long' });
  }
  if (status === 404) return new ZelkovaError('not_found', `The runtime did not find the resource: ${message}`, vendor);
  if (status === 408) return new ZelkovaError('source_unavailable', 'The runtime did not get the request in time.', { ...vendor, reason: 'request_timeout' });
  if (status === 403) {
    return new ZelkovaError('source_unavailable', `The runtime refused the key for this call: ${message}`, { ...vendor, reason: 'permission_refused' });
  }
  if (status === 400 || status === 422) return new ZelkovaError('invalid_input', `The runtime refused the request: ${message}`, vendor);
  return new ZelkovaError('internal', `The runtime failed with status ${status}: ${message}`, vendor);
}

/** The wait in milliseconds that the runtime asked for, from `retry-after-ms` or `retry-after`. */
export function retryAfterMs(headers: Headers | undefined): number | undefined {
  const millis = headers?.get('retry-after-ms') ?? null;
  if (millis !== null) {
    const value = Number(millis);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  const after = headers?.get('retry-after') ?? null;
  if (after === null) return undefined;
  const seconds = Number(after);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(after);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

function abortReason(signal: AbortSignal): ZelkovaError {
  const reason: unknown = signal.reason;
  if (reason instanceof ZelkovaError) return reason;
  return new ZelkovaError('cancelled', 'The model call stopped because its signal aborted.', undefined, { cause: reason });
}
