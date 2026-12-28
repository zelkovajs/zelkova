import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ModelImage } from '@zelkovajs/adapter-kit/contracts';
import type { FakeModelReply, FakeReceivedRequest, ModelAdapterFake } from '@zelkovajs/core/testing';

/** A raw reply of the fake: a status, a body and headers. A test sends it with `replyRaw`. */
export interface RawReply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/**
 * An in-process fake of an OpenAI-compatible API on 127.0.0.1. It answers
 * `GET /v1/models` and `POST /v1/chat/completions` in the shapes that OpenAI, Ollama
 * and vLLM document. No test calls a real runtime.
 */
export interface FakeOpenAI extends ModelAdapterFake {
  /** The base URL with the `/v1` part. */
  readonly baseUrl: string;
  /** Adds a raw reply to the queue of `POST /v1/chat/completions`. */
  replyRaw(reply: RawReply): void;
  /** The raw JSON bodies of `POST /v1/chat/completions`, in order. */
  bodies(): readonly Record<string, unknown>[];
  /** The headers of each request, `GET /v1/models` too, in order. */
  headers(): readonly IncomingMessage['headers'][];
  close(): Promise<void>;
}

/**
 * Starts the fake.
 * @param models the entries of `GET /v1/models`.
 * @param credential the key that the fake accepts. With `null`, the fake accepts each request, as Ollama does.
 */
export async function startFakeOpenAI(models: readonly Record<string, unknown>[], credential: string | null = 'sk-test-key'): Promise<FakeOpenAI> {
  let queue: Array<FakeModelReply | RawReply> = [];
  let received: FakeReceivedRequest[] = [];
  let bodies: Record<string, unknown>[] = [];
  let headers: IncomingMessage['headers'][] = [];
  let closed = 0;

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    headers.push(req.headers);

    if (credential !== null && req.headers.authorization !== `Bearer ${credential}`) {
      error(res, 401, { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' });
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      json(res, 200, { object: 'list', data: models });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      error(res, 404, { message: 'Not found.' });
      return;
    }

    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    bodies.push(body);
    received.push(toReceived(body));

    const reply = queue.shift();
    if (reply === undefined) {
      error(res, 500, { message: 'The fake has no reply in its queue.' });
      return;
    }
    if ('status' in reply) {
      json(res, reply.status, reply.body, reply.headers);
      return;
    }
    switch (reply.kind) {
      case 'text':
        json(res, 200, chat({ content: reply.text }, 'stop', reply.usage));
        return;
      case 'max_tokens':
        json(res, 200, chat({ content: reply.text }, 'length', undefined));
        return;
      case 'tool_call':
        // A reasoning model gives its reasoning before a tool call. The tool loop sends it back.
        json(res, 200, chat({
          content: null,
          reasoning_content: 'The user needs the customer.',
          tool_calls: reply.calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } })),
        }, 'tool_calls', undefined));
        return;
      case 'rate_limited':
        error(res, 429, { message: 'Rate limit reached.', type: 'requests', code: 'rate_limit_exceeded' }, { 'retry-after-ms': String(reply.retryAfterMs) });
        return;
      case 'overloaded':
        // Chat Completions has no 529, so an overload is a 503.
        error(res, 503, { message: 'The engine is currently overloaded.' });
        return;
      case 'server_error':
        error(res, 500, { message: 'The server had an error.' });
        return;
      case 'credential_rejected':
        error(res, 401, { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' });
        return;
      case 'context_too_long':
        error(res, 400, {
          message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
          type: 'invalid_request_error',
          param: 'messages',
          code: 'context_length_exceeded',
        });
        return;
      case 'hang':
        res.on('close', () => {
          if (!res.writableEnded) closed += 1;
        });
        return;
    }
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    credential: credential ?? 'unused',
    reply: (reply) => {
      queue.push(reply);
    },
    replyRaw: (reply) => {
      queue.push(reply);
    },
    received: () => received,
    closedByClient: () => closed,
    bodies: () => bodies,
    headers: () => headers,
    reset: () => {
      queue = [];
      received = [];
      bodies = [];
      headers = [];
      closed = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface ChatMessage {
  role: string;
  content?: string | null | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

const textOf = ({ content }: ChatMessage): string => (Array.isArray(content) ? content.map((part) => part.text ?? '').join('') : (content ?? ''));

function imagesOf({ content }: ChatMessage): ModelImage[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap(({ image_url }) => {
    if (image_url === undefined) return [];
    const data = /^data:([^;]+);base64,(.*)$/.exec(image_url.url);
    return [data === null ? { url: image_url.url } : { mediaType: data[1] as 'image/png', data: data[2]! }];
  });
}

function toReceived(body: Record<string, unknown>): FakeReceivedRequest {
  const all = body.messages as ChatMessage[];
  const system = all[0]?.role === 'system' ? textOf(all[0]) : '';
  const messages = all.filter((m) => m.role !== 'system');
  const format = body.response_format as { json_schema?: { schema?: object } } | undefined;
  return {
    system,
    messages: messages.map((m) => ({ role: m.role, text: m.role === 'tool' ? '' : textOf(m) })),
    images: messages.flatMap(imagesOf),
    maxOutputTokens: (body.max_completion_tokens ?? body.max_tokens) as number,
    responseSchema: format?.json_schema?.schema,
    tools: ((body.tools as Array<{ function: { name: string } }> | undefined) ?? []).map((tool) => tool.function.name),
    toolCalls: messages.flatMap((m) => m.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) as unknown })),
    // Chat Completions has no error flag, so the fake reads each result as a success.
    toolResults: messages.filter((m) => m.role === 'tool').map((m) => ({ callId: m.tool_call_id!, content: textOf(m), isError: false })),
  };
}

/** A reply of Chat Completions. `usage` is in the terms of Zelkova: `inputTokens` excludes the cached tokens. */
function chat(
  message: Record<string, unknown>,
  finishReason: string,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | undefined,
): Record<string, unknown> {
  const cached = usage?.cachedInputTokens ?? 0;
  const prompt = (usage?.inputTokens ?? 10) + cached;
  const completion = usage?.outputTokens ?? 2;
  return {
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: 1_796_600_000,
    model: 'fake',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached } },
  };
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function error(res: ServerResponse, status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): void {
  json(res, status, { error: { type: null, param: null, code: null, ...body } }, extra);
}
