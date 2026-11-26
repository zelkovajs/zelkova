import Anthropic from '@anthropic-ai/sdk';

import { ZelkovaError } from '@zelkovajs/contracts';
import { ModelAdapterKind } from '@zelkovajs/llm';
import type {
  AdapterCallContext,
  ConfigurableModel,
  ContentPart,
  ModelAdapter,
  ModelConfig,
  ModelRequest,
  ModelResponse,
} from '@zelkovajs/llm';

// SPECS.md, section "Shipped adapters", part "Model adapters", states the rules of this
// adapter. Milestone 1 builds text and structured output. Tool calls arrive in milestone 3.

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

/** The SDK requests a long timeout for a large `max_tokens`. The LLM provider sets its own call timeout, so this value only stops that check. */
const SDK_TIMEOUT_MS = 10 * 60 * 1000;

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
    this.capabilities = { tools: false, structuredOutput: false, contextTokens: config.contextTokens ?? DEFAULT_CONTEXT_TOKENS };
  }

  /**
   * Opens the adapter with the API key. It reads the model from the Models API, so a
   * rejected key or an unknown model fails here and not at the first call.
   * @throws {ZelkovaError} `source_unavailable` if the key is missing or the vendor rejects it.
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
    let info: Anthropic.ModelInfo;
    try {
      info = await client.models.retrieve(this.config.model);
    } catch (error) {
      const mapped = mapError(error, undefined);
      // `open` reports each failure as `source_unavailable`. The model is then unavailable.
      if (mapped.code === 'source_unavailable') throw mapped;
      throw new ZelkovaError('source_unavailable', `The Anthropic model "${this.config.model}" did not open: ${mapped.message}`, {
        ...mapped.details,
        reason: mapped.details?.reason ?? (mapped.code === 'not_found' ? 'model_not_found' : mapped.code),
      }, { cause: error });
    }
    this.capabilities = {
      tools: false,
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
  if (request.tools !== undefined && request.tools.length > 0) {
    throw new ZelkovaError('invalid_input', 'The Anthropic adapter does not support tools yet.');
  }
  const messages: Anthropic.MessageParam[] = request.messages.map((message) => {
    if (message.role === 'tool') {
      throw new ZelkovaError('invalid_input', 'The Anthropic adapter does not support tool results yet.');
    }
    return { role: message.role, content: message.content.map(toBlock) };
  });
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: request.maxOutputTokens,
    messages,
    ...(request.system.length > 0 ? { system: request.system } : {}),
  };
  if (request.responseSchema !== undefined && structuredOutput) {
    params.output_config = { format: { type: 'json_schema', schema: stripMeta(request.responseSchema) } };
  }
  return params;
}

function toBlock(part: ContentPart): Anthropic.TextBlockParam {
  if (part.type !== 'text') {
    throw new ZelkovaError('invalid_input', `The Anthropic adapter does not support the content part "${part.type}" yet.`);
  }
  return { type: 'text', text: part.text };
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
    // A thinking block is not part of the reply. Milestone 3 must send it back in a tool loop.
    if (block.type === 'text') content.push({ type: 'text', text: block.text });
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
    return new ZelkovaError('timeout', 'The Anthropic API did not answer in time.', vendor, { cause: error });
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
  const millis = headers?.get('retry-after-ms');
  if (millis !== null && millis !== undefined) {
    const value = Number(millis);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  const after = headers?.get('retry-after');
  if (after === null || after === undefined) return undefined;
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
