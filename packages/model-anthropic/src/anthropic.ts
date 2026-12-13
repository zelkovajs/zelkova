import Anthropic from '@anthropic-ai/sdk';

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

// SPECS.md, section "Shipped adapters", part "Model adapters", states the rules of this
// adapter. It sends text, structured output and tool calls.
//
// A thinking block of the vendor goes into a `vendor` part with the vendor `anthropic`.
// The tool loop sends each such part back in the next request, at the same place.

/** The configuration of an Anthropic model. */
export interface AnthropicConfig extends ModelConfig {
  /** The vendor's model ID, for example `claude-sonnet-5-5`. */
  model: string;
  /**
   * The base URL of the Messages API. The default is the URL of the SDK,
   * `https://api.anthropic.com`. Set it only for a proxy or a test fake.
   */
  baseUrl?: string;
  /**
   * The context size in tokens before `open` reads it from the Models API.
   * `open` replaces it with the value of the vendor. Default 200,000.
   */
  contextTokens?: number;
}

/** The context size before `open` reads the real value. It is the smallest size of a current model. */
export const DEFAULT_CONTEXT_TOKENS = 200_000;

/** The vendor name in a `vendor` part that this adapter writes and reads. */
export const VENDOR = 'anthropic';

/** The SDK requests a long timeout for a large `max_tokens`. The LLM provider sets its own call timeout, so this value only stops that check. */
const SDK_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The longest time of `open`. An open reads only the model, so it does not need the
 * long timeout of a call (#705).
 */
export const OPEN_TIMEOUT_MS = 30_000;

/**
 * The model adapter for the Anthropic Messages API. It calls the API through the
 * official SDK `@anthropic-ai/sdk`.
 */
@ModelAdapterKind({ kind: 'anthropic' })
export class AnthropicModel implements ModelAdapter {
  declare static configure: ConfigurableModel<AnthropicConfig>['configure'];

  capabilities: ModelAdapter['capabilities'];
  private client: Anthropic | undefined;

  constructor(readonly config: AnthropicConfig) {
    if (typeof config?.model !== 'string' || config.model.length === 0) {
      throw new ZelkovaError('invalid_input', 'The Anthropic model has no model ID in its configuration.');
    }
    this.capabilities = { tools: true, structuredOutput: false, contextTokens: config.contextTokens ?? DEFAULT_CONTEXT_TOKENS };
  }

  /**
   * Opens the adapter with the API key. It reads the model from the Models API, so a
   * rejected key or an unknown model fails here and not at the first call. The open ends
   * within `OPEN_TIMEOUT_MS`.
   * @throws {ZelkovaError} `source_unavailable` for each failure, with the reason `timeout`
   *   after `OPEN_TIMEOUT_MS`. The model is then unavailable.
   */
  async open(credential: string | null): Promise<void> {
    if (credential === null || credential.length === 0) {
      throw new ZelkovaError('source_unavailable', 'The Anthropic model has no API key.', { reason: 'credential_missing' });
    }
    const client = new Anthropic({
      apiKey: credential,
      authToken: null,
      ...(this.config.baseUrl !== undefined ? { baseURL: this.config.baseUrl } : {}),
      // The LLM provider retries in place with its own rules, so the SDK does not retry.
      maxRetries: 0,
      timeout: SDK_TIMEOUT_MS,
    });
    // A signal, not the SDK timeout: the SDK timeout ends when the headers arrive, and the
    // signal also covers the read of the body.
    const limit = new AbortController();
    const timer = setTimeout(() => {
      limit.abort(new ZelkovaError('source_unavailable', `The Anthropic API did not answer in ${OPEN_TIMEOUT_MS / 1000} seconds.`, { reason: 'timeout' }));
    }, OPEN_TIMEOUT_MS);
    let info: Anthropic.ModelInfo;
    try {
      info = await client.models.retrieve(this.config.model, null, { signal: limit.signal });
    } catch (error) {
      const mapped = mapError(error, limit.signal);
      // `open` reports each failure as `source_unavailable`. The model is then unavailable.
      if (mapped.code === 'source_unavailable') throw mapped;
      throw new ZelkovaError('source_unavailable', `The Anthropic model "${this.config.model}" did not open: ${mapped.message}`, {
        ...mapped.details,
        reason: mapped.details?.reason ?? (mapped.code === 'not_found' ? 'model_not_found' : mapped.code),
      }, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    this.capabilities = {
      tools: true,
      structuredOutput: info.capabilities?.structured_outputs?.supported === true,
      contextTokens: info.max_input_tokens ?? this.capabilities.contextTokens,
    };
    this.client = client;
  }

  async close(): Promise<void> {
    this.client = undefined;
  }

  /**
   * Sends one request to the Messages API.
   * @throws {ZelkovaError} with the code of the error table in SPECS.md. An aborted
   *   signal rejects with the reason of the signal, or with `cancelled`.
   */
  async complete(request: ModelRequest, ctx: AdapterCallContext): Promise<ModelResponse> {
    const client = this.client;
    if (client === undefined) {
      throw new ZelkovaError('source_unavailable', `The Anthropic model "${this.config.model}" is not open.`);
    }
    if (ctx.signal.aborted) throw abortReason(ctx.signal);
    const params = toParams(this.config.model, request, this.capabilities.structuredOutput);
    let message: Anthropic.Message;
    try {
      message = await client.messages.create(params, {
        signal: ctx.signal,
        timeout: SDK_TIMEOUT_MS,
        headers: { 'Idempotency-Key': ctx.idempotencyKey },
      });
    } catch (error) {
      throw mapError(error, ctx.signal);
    }
    return toResponse(message);
  }
}

/**
 * Builds the parameters of the Messages API. The SDK sends API version `2026-10-21`,
 * which refuses `temperature`, so the adapter does not send it.
 */
export function toParams(model: string, request: ModelRequest, structuredOutput: boolean): Anthropic.MessageCreateParamsNonStreaming {
  const messages: Anthropic.MessageParam[] = [];
  for (const message of request.messages) {
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const blocks = message.content.flatMap((part) => toBlocks(part, message.role));
    const last = messages.at(-1);
    // The API alternates the roles. A tool message and a user message after it become one user message.
    if (last !== undefined && last.role === role) (last.content as Anthropic.ContentBlockParam[]).push(...blocks);
    // A message with only a vendor part of a different vendor has no block. The API refuses an empty message.
    else if (blocks.length > 0) messages.push({ role, content: blocks });
  }
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: request.maxOutputTokens,
    messages,
    ...(request.system.length > 0 ? { system: request.system } : {}),
  };
  if (request.tools !== undefined && request.tools.length > 0) {
    params.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: { type: 'object', ...stripMeta(tool.inputSchema) },
    }));
  }
  if (request.responseSchema !== undefined && structuredOutput) {
    params.output_config = { format: { type: 'json_schema', schema: stripMeta(request.responseSchema) } };
  }
  return params;
}

/**
 * Converts one part to the blocks of the Messages API. A `vendor` part of a different
 * vendor gives no block.
 * @throws {ZelkovaError} `invalid_input` if the part cannot be in a message of this role.
 */
function toBlocks(part: ContentPart, role: Message['role']): Anthropic.ContentBlockParam[] {
  switch (part.type) {
    case 'text':
      if (role === 'tool') break;
      return [{ type: 'text', text: part.text }];
    case 'tool_call':
      if (role !== 'assistant') break;
      return [{ type: 'tool_use', id: part.id, name: part.name, input: part.input }];
    case 'tool_result':
      if (role !== 'tool') break;
      return [{ type: 'tool_result', tool_use_id: part.callId, content: part.content, is_error: part.isError }];
    case 'vendor':
      if (part.vendor !== VENDOR) return [];
      if (role !== 'assistant') break;
      return [toThinkingBlock(part.data)];
  }
  throw new ZelkovaError('invalid_input', `A ${role} message cannot hold the content part "${part.type}".`);
}

/**
 * Reads the thinking block that `toResponse` put into a `vendor` part. The API needs the
 * block exactly as it sent it, so the adapter copies only the fields of the block.
 */
function toThinkingBlock(data: unknown): Anthropic.ThinkingBlockParam | Anthropic.RedactedThinkingBlockParam {
  const block = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (block.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string') {
    return { type: 'thinking', thinking: block.thinking, signature: block.signature };
  }
  if (block.type === 'redacted_thinking' && typeof block.data === 'string') {
    return { type: 'redacted_thinking', data: block.data };
  }
  throw new ZelkovaError('invalid_input', 'A vendor part of the vendor "anthropic" holds no thinking block.');
}

/** Removes the `$schema` key that zod writes. The API reads only the schema itself. */
function stripMeta(schema: object): Record<string, unknown> {
  const { $schema: _omit, ...rest } = schema as Record<string, unknown>;
  void _omit;
  return rest;
}

/** Converts a reply of the Messages API to a `ModelResponse`. */
export function toResponse(message: Anthropic.Message): ModelResponse {
  if (message.stop_reason === 'refusal') {
    throw new ZelkovaError('non_retryable', 'The model refused the request.', {
      reason: 'model_refused',
      category: message.stop_details?.category ?? null,
    });
  }
  const content: ContentPart[] = [];
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text });
        break;
      case 'tool_use':
        content.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
        break;
      // The tool loop must send each thinking block back without a change, in its place.
      case 'thinking':
        content.push({ type: 'vendor', vendor: VENDOR, data: { type: 'thinking', thinking: block.thinking, signature: block.signature } });
        break;
      case 'redacted_thinking':
        content.push({ type: 'vendor', vendor: VENDOR, data: { type: 'redacted_thinking', data: block.data } });
        break;
      default:
        // The adapter offers no server tool, so the other blocks of the vendor do not occur.
        break;
    }
  }
  const usage = message.usage;
  return {
    content,
    stopReason: toStopReason(message.stop_reason),
    usage: {
      // `input_tokens` excludes the tokens that the cache wrote or read. The cache write
      // costs about the input price, so the adapter counts it as input.
      inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
      cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    },
  };
}

function toStopReason(reason: Anthropic.StopReason | null): ModelResponse['stopReason'] {
  switch (reason) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    default:
      return 'end';
  }
}

/** The text of a vendor error that says the request is longer than the context of the model. */
const CONTEXT_TOO_LONG = /prompt is too long|context window|too many (input )?tokens/i;

/**
 * Maps an error of the SDK to a `ZelkovaError` with the rules of SPECS.md, section
 * "Shipped adapters": `429` is `rate_limited` with the retry delay, overload and `5xx`
 * are `source_unavailable`, a rejected key is `source_unavailable` with
 * `credential_rejected`, and a too long request is `invalid_input` with `context_too_long`.
 */
export function mapError(error: unknown, signal: AbortSignal | undefined): ZelkovaError {
  if (error instanceof ZelkovaError) return error;
  if (signal?.aborted === true) return abortReason(signal);
  if (error instanceof Anthropic.APIUserAbortError) {
    return new ZelkovaError('cancelled', 'The model call stopped because its signal aborted.', undefined, { cause: error });
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ZelkovaError('timeout', 'The Anthropic API did not answer in time.', undefined, { cause: error });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ZelkovaError('source_unavailable', 'The Anthropic API cannot be reached.', { reason: 'connection_failed' }, { cause: error });
  }
  if (!(error instanceof Anthropic.APIError)) {
    return new ZelkovaError('internal', error instanceof Error ? error.message : String(error), undefined, { cause: error });
  }
  const status = error.status ?? 0;
  const vendor = { status, type: error.type ?? null, requestId: error.requestID ?? null };
  const message = error.apiMessage ?? error.message;
  if (status === 401 || error.type === 'authentication_error') {
    return new ZelkovaError('source_unavailable', 'The Anthropic API rejected the API key.', { ...vendor, reason: 'credential_rejected' }, { cause: error });
  }
  if (status === 429) {
    const retryAfter = retryAfterMs(error.headers);
    return new ZelkovaError('rate_limited', 'The Anthropic API limited the rate of calls.', {
      ...vendor,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      ...(error.errorCode !== null ? { errorCode: error.errorCode } : {}),
    }, { cause: error });
  }
  if (status === 529 || status >= 500 || error.type === 'overloaded_error' || error.type === 'api_error') {
    return new ZelkovaError('source_unavailable', `The Anthropic API failed with status ${status}.`, vendor, { cause: error });
  }
  if (status === 413 || (status === 400 && CONTEXT_TOO_LONG.test(message))) {
    return new ZelkovaError('invalid_input', 'The request is longer than the context of the model.', { ...vendor, reason: 'context_too_long' }, { cause: error });
  }
  if (status === 404) {
    return new ZelkovaError('not_found', `The Anthropic API did not find the resource: ${message}`, vendor, { cause: error });
  }
  if (status === 408) {
    return new ZelkovaError('source_unavailable', 'The Anthropic API did not get the request in time.', { ...vendor, reason: 'request_timeout' }, { cause: error });
  }
  if (status === 403) {
    return new ZelkovaError('source_unavailable', `The Anthropic API refused the key for this call: ${message}`, { ...vendor, reason: 'permission_refused' }, { cause: error });
  }
  if (status === 400 || status === 422) {
    return new ZelkovaError('invalid_input', `The Anthropic API refused the request: ${message}`, vendor, { cause: error });
  }
  return new ZelkovaError('internal', `The Anthropic API failed with status ${status}: ${message}`, vendor, { cause: error });
}

/** The wait in milliseconds that the vendor asked for, from `retry-after-ms` or `retry-after`. */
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
