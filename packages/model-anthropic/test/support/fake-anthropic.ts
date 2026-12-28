import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ModelImage } from '@zelkovajs/adapter-kit/contracts';
import type { FakeModelReply, FakeReceivedRequest, ModelAdapterFake } from '@zelkovajs/core/testing';

/** The model info of the fake Models API. */
export interface FakeModelInfo {
  id: string;
  maxInputTokens: number;
  structuredOutputs: boolean;
  imageInput: boolean;
}

/**
 * An in-process fake of the Anthropic API on 127.0.0.1. It answers
 * `GET /v1/models/{id}` and `POST /v1/messages` in the format of the vendor.
 * No test calls the real API.
 */
export interface FakeAnthropic extends ModelAdapterFake {
  readonly baseUrl: string;
  /** The raw JSON bodies of `POST /v1/messages`, in order. */
  bodies(): readonly Record<string, unknown>[];
  /** The headers of each `POST /v1/messages`, in order. */
  headers(): readonly IncomingMessage['headers'][];
  /** The raw text of each body of `POST /v1/messages`, in order. */
  rawBodies(): readonly string[];
  /** Queues a reply that the fake sends as it is, with the status 200. */
  replyMessage(message: Record<string, unknown>): void;
  close(): Promise<void>;
}

export async function startFakeAnthropic(models: readonly FakeModelInfo[], credential = 'sk-ant-test-key'): Promise<FakeAnthropic> {
  let queue: Array<FakeModelReply | { kind: 'message'; message: Record<string, unknown> }> = [];
  let rawBodies: string[] = [];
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
    const url = new URL(req.url ?? '/', 'http://fake');

    // SDK 1.x sends the API key as a bearer token. Older clients send `x-api-key`.
    if (req.headers.authorization !== `Bearer ${credential}` && req.headers['x-api-key'] !== credential) {
      error(res, 401, 'authentication_error', 'invalid x-api-key');
      return;
    }

    const modelPath = /^\/v1\/models\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && modelPath !== null) {
      const model = models.find((m) => m.id === decodeURIComponent(modelPath[1]!));
      if (model === undefined) {
        error(res, 404, 'not_found_error', `model: ${modelPath[1]}`);
        return;
      }
      json(res, 200, {
        type: 'model',
        id: model.id,
        display_name: model.id,
        created_at: '2026-11-01T00:00:00Z',
        max_input_tokens: model.maxInputTokens,
        max_tokens: 128_000,
        capabilities: { structured_outputs: { supported: model.structuredOutputs }, image_input: { supported: model.imageInput } },
      });
      return;
    }

    if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
      error(res, 404, 'not_found_error', 'Not found');
      return;
    }

    const raw = Buffer.concat(chunks).toString('utf8');
    rawBodies.push(raw);
    const body = JSON.parse(raw) as Record<string, unknown>;
    bodies.push(body);
    headers.push(req.headers);
    received.push(toReceived(body));

    const reply = queue.shift();
    if (reply === undefined) {
      error(res, 500, 'api_error', 'The fake has no reply in its queue.');
      return;
    }
    switch (reply.kind) {
      case 'message':
        json(res, 200, reply.message);
        return;
      case 'text':
      case 'max_tokens': {
        const usage = reply.kind === 'text' ? reply.usage : undefined;
        json(res, 200, message(body.model as string, [{ type: 'text', text: reply.text, citations: null }], reply.kind === 'text' ? 'end_turn' : 'max_tokens', usage));
        return;
      }
      case 'tool_call': {
        // A model with extended thinking thinks before it calls a tool. The tool loop must send both blocks back.
        const blocks = [
          { type: 'thinking', thinking: 'The user needs the customer.', signature: 'sig_fake' },
          { type: 'redacted_thinking', data: 'redacted_fake' },
          ...reply.calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input, caller: { type: 'direct' } })),
        ];
        json(res, 200, message(body.model as string, blocks, 'tool_use', undefined));
        return;
      }
      case 'rate_limited':
        res.setHeader('retry-after', String(reply.retryAfterMs / 1000));
        error(res, 429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit');
        return;
      case 'overloaded':
        error(res, 529, 'overloaded_error', 'Overloaded');
        return;
      case 'server_error':
        error(res, 500, 'api_error', 'Internal server error');
        return;
      case 'credential_rejected':
        error(res, 401, 'authentication_error', 'invalid x-api-key');
        return;
      case 'context_too_long':
        error(res, 400, 'invalid_request_error', 'prompt is too long: 1200000 tokens > 1000000 maximum');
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
    baseUrl: `http://127.0.0.1:${port}`,
    credential,
    reply: (reply) => {
      queue.push(reply);
    },
    received: () => received,
    closedByClient: () => closed,
    bodies: () => bodies,
    headers: () => headers,
    rawBodies: () => rawBodies,
    replyMessage: (message) => {
      queue.push({ kind: 'message', message });
    },
    reset: () => {
      queue = [];
      rawBodies = [];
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

interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
  source?: { type: string; url: string; media_type: 'image/png'; data: string };
}

function toReceived(body: Record<string, unknown>): FakeReceivedRequest {
  const raw = body.messages as Array<{ role: string; content: string | Block[] }>;
  const blocks = (m: { content: string | Block[] }): Block[] => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content);
  const messages = raw.map((m) => ({
    role: m.role,
    text: blocks(m).map((block) => block.text ?? '').join(''),
  }));
  const all = raw.flatMap(blocks);
  const format = (body.output_config as { format?: { schema?: object } } | undefined)?.format;
  return {
    system: typeof body.system === 'string' ? body.system : '',
    messages,
    maxOutputTokens: body.max_tokens as number,
    responseSchema: format?.schema,
    tools: ((body.tools as Array<{ name: string }> | undefined) ?? []).map((tool) => tool.name),
    images: all.filter((b) => b.type === 'image').map(({ source }): ModelImage => (source!.type === 'url' ? { url: source!.url } : { mediaType: source!.media_type, data: source!.data })),
    toolCalls: all.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id!, name: b.name!, input: b.input })),
    toolResults: all.filter((b) => b.type === 'tool_result').map((b) => ({ callId: b.tool_use_id!, content: b.content!, isError: b.is_error === true })),
  };
}

function message(
  model: string,
  content: readonly Record<string, unknown>[],
  stopReason: string,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | undefined,
): Record<string, unknown> {
  const cached = usage?.cachedInputTokens ?? 0;
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: null,
    usage: {
      // `inputTokens` of Zelkova and `input_tokens` of the vendor both exclude the tokens that the cache read.
      input_tokens: usage?.inputTokens ?? 10,
      output_tokens: usage?.outputTokens ?? 2,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('request-id', 'req_fake');
  res.end(JSON.stringify(body));
}

function error(res: ServerResponse, status: number, type: string, message: string): void {
  json(res, status, { type: 'error', error: { type, message }, request_id: 'req_fake' });
}
