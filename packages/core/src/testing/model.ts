import { describe, expect, it } from 'vitest';

import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode } from '../contracts/index.js';
import { retryDelayMs } from '../llm/index.js';
import type { AdapterCallContext, ModelAdapter, ModelImage, ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';

/** What the fake of the vendor API does at the next call to `complete`. */
export type FakeModelReply =
  | { kind: 'text'; text: string; usage?: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } }
  | { kind: 'max_tokens'; text: string }
  /**
   * The model calls tools, with the stop reason `tool_calls`. The fake can add parts that
   * only its adapter reads, for example a thinking block. The suite sends them back.
   */
  | { kind: 'tool_call'; calls: Array<{ id: string; name: string; input: unknown }> }
  /** The vendor limits the rate, and asks for a wait in milliseconds. */
  | { kind: 'rate_limited'; retryAfterMs: number }
  | { kind: 'overloaded' }
  | { kind: 'server_error' }
  /** The vendor rejects the key during a call, for example after a revocation. */
  | { kind: 'credential_rejected' }
  | { kind: 'context_too_long' }
  /** The vendor does not answer until the client closes the request. */
  | { kind: 'hang' };

/** A request as the fake of the vendor API received it, in the terms of `ModelRequest`. */
export interface FakeReceivedRequest {
  system: string;
  /** The text of each message, in order. */
  messages: Array<{ role: string; text: string }>;
  maxOutputTokens: number;
  /** The JSON Schema of the response, if the request sent one. */
  responseSchema: object | undefined;
  /** The names of the tools that the request offered. A fake of an adapter without tools can omit it. */
  tools?: string[];
  /** Each image of each message, in order. A fake of an adapter without image support can omit it. */
  images?: ModelImage[];
  /** Each tool call of each message, in order. A fake of an adapter without tools can omit it. */
  toolCalls?: Array<{ id: string; name: string; input: unknown }>;
  /** Each tool result of each message, in order. A fake of an adapter without tools can omit it. */
  toolResults?: Array<{ callId: string; content: string; isError: boolean }>;
}

/**
 * An in-process fake of the vendor API. Each adapter package writes one for its vendor.
 * The suite tells the fake what to answer, and reads what the fake received.
 */
export interface ModelAdapterFake {
  /** The API key that the fake accepts. Each other key is a rejected key. */
  readonly credential: string;
  /** Adds a reply to the queue. Each call to the vendor takes the first reply of the queue. */
  reply(reply: FakeModelReply): void;
  /** The requests that the fake received, in order. */
  received(): readonly FakeReceivedRequest[];
  /** The number of `hang` requests that the client closed. */
  closedByClient(): number;
  /** Clears the queue and the received requests. */
  reset(): void;
}

/**
 * Registers the conformance tests of a model adapter with Vitest.
 * @param make returns a new adapter that is not open. The suite opens it and closes it.
 * @param fake the in-process fake of the vendor API that the adapter calls.
 */
export function modelAdapterConformance(make: () => Promise<ModelAdapter>, fake: ModelAdapterFake): void {
  const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
    system: 'You answer in one word.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Say hello.' }] }],
    maxOutputTokens: 256,
    ...extra,
  });
  const ctx = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({ signal, idempotencyKey: 'run_test:step' });

  async function opened(): Promise<ModelAdapter> {
    fake.reset();
    const adapter = await make();
    await adapter.open(fake.credential);
    return adapter;
  }

  async function rejection(promise: Promise<unknown>): Promise<ZelkovaError> {
    const error = await promise.then(
      () => undefined,
      (raw: unknown) => raw,
    );
    expect(error, 'the call did not fail').toBeInstanceOf(ZelkovaError);
    return error as ZelkovaError;
  }

  async function expectCode(reply: FakeModelReply, code: ErrorCode, reason?: string): Promise<ZelkovaError> {
    const adapter = await opened();
    try {
      fake.reply(reply);
      const error = await rejection(adapter.complete(request(), ctx()));
      expect(error.code).toBe(code);
      if (reason !== undefined) expect(error.details?.reason).toBe(reason);
      return error;
    } finally {
      await adapter.close();
    }
  }

  describe('model adapter conformance', () => {
    it('reports its capabilities after open', async () => {
      const adapter = await opened();
      try {
        expect(typeof adapter.capabilities.tools).toBe('boolean');
        expect(typeof adapter.capabilities.structuredOutput).toBe('boolean');
        expect(Number.isInteger(adapter.capabilities.contextTokens)).toBe(true);
        expect(adapter.capabilities.contextTokens).toBeGreaterThan(0);
      } finally {
        await adapter.close();
      }
    });

    it('returns a plain completion as text with the stop reason end', async () => {
      const adapter = await opened();
      try {
        fake.reply({ kind: 'text', text: 'Hello' });
        const response = await adapter.complete(request(), ctx());
        expect(response.content).toEqual([{ type: 'text', text: 'Hello' }]);
        expect(response.stopReason).toBe('end');
        const [sent] = fake.received();
        expect(sent).toMatchObject({
          system: 'You answer in one word.',
          messages: [{ role: 'user', text: 'Say hello.' }],
          maxOutputTokens: 256,
        });
      } finally {
        await adapter.close();
      }
    });

    it('reports the stop reason max_tokens', async () => {
      const adapter = await opened();
      try {
        fake.reply({ kind: 'max_tokens', text: 'Hel' });
        const response = await adapter.complete(request(), ctx());
        expect(response.stopReason).toBe('max_tokens');
      } finally {
        await adapter.close();
      }
    });

    it('returns the token counts of the vendor', async () => {
      const adapter = await opened();
      try {
        fake.reply({ kind: 'text', text: 'Hello', usage: { inputTokens: 1_200, outputTokens: 34, cachedInputTokens: 800 } });
        const response = await adapter.complete(request(), ctx());
        expect(response.usage.inputTokens).toBe(1_200);
        expect(response.usage.outputTokens).toBe(34);
        expect(response.usage.cachedInputTokens ?? 0).toBe(800);
      } finally {
        await adapter.close();
      }
    });

    it('sends the response schema only when it supports structured output', async () => {
      const adapter = await opened();
      try {
        const schema = { type: 'object', properties: { word: { type: 'string' } }, required: ['word'], additionalProperties: false };
        fake.reply({ kind: 'text', text: '{"word":"Hello"}' });
        await adapter.complete(request({ responseSchema: schema }), ctx());
        const [sent] = fake.received();
        if (adapter.capabilities.structuredOutput) expect(sent?.responseSchema).toEqual(schema);
        else expect(sent?.responseSchema).toBeUndefined();
      } finally {
        await adapter.close();
      }
    });

    it('sends an image with a URL and an image with data', async ({ skip }) => {
      const adapter = await opened();
      try {
        if (adapter.capabilities.images !== true) skip();
        const images: ModelImage[] = [{ url: 'https://example.com/cat.jpg' }, { mediaType: 'image/png', data: 'iVBORw0KGgo=' }];
        fake.reply({ kind: 'text', text: 'A cat' });
        const content = [...images.map((image) => ({ type: 'image' as const, image })), { type: 'text' as const, text: 'What is this?' }];
        await adapter.complete(request({ messages: [{ role: 'user', content }] }), ctx());
        const [sent] = fake.received();
        expect(sent?.images).toEqual(images);
        expect(sent?.messages).toEqual([{ role: 'user', text: 'What is this?' }]);
      } finally {
        await adapter.close();
      }
    });

    it('returns a tool call, and sends its result back in the next request', async ({ skip }) => {
      const adapter = await opened();
      try {
        // An adapter without tools has no tool round trip.
        if (!adapter.capabilities.tools) skip();
        const tools = [{
          name: 'lookup_customer',
          description: 'Finds a customer by ID.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        }];
        const call = { id: 'call_1', name: 'lookup_customer', input: { id: 'c-42' } };
        fake.reply({ kind: 'tool_call', calls: [call] });
        const first = await adapter.complete(request({ tools }), ctx());
        expect(first.stopReason).toBe('tool_calls');
        expect(first.content.filter((part) => part.type === 'tool_call')).toEqual([{ type: 'tool_call', ...call }]);
        expect(fake.received()[0]?.tools).toEqual(['lookup_customer']);

        // The provider saves each response as JSON, and replays it after a restart.
        const saved = JSON.parse(JSON.stringify(first)) as ModelResponse;
        expect(saved).toEqual(first);
        const result = { type: 'tool_result' as const, callId: 'call_1', content: '{"name":"Ada"}', isError: false };
        fake.reply({ kind: 'text', text: 'Ada' });
        const second = await adapter.complete(request({
          tools,
          messages: [
            ...request().messages,
            { role: 'assistant', content: saved.content },
            { role: 'tool', content: [result] },
          ],
        }), ctx());
        expect(second.content).toEqual([{ type: 'text', text: 'Ada' }]);
        expect(second.stopReason).toBe('end');
        const sent = fake.received()[1];
        expect(sent?.toolCalls).toEqual([call]);
        expect(sent?.toolResults).toEqual([{ callId: 'call_1', content: '{"name":"Ada"}', isError: false }]);
      } finally {
        await adapter.close();
      }
    });

    describe('error mapping', () => {
      it('maps a rate limit to rate_limited with the retry delay of the vendor', async () => {
        const error = await expectCode({ kind: 'rate_limited', retryAfterMs: 2_000 }, 'rate_limited');
        expect(retryDelayMs(1, error.details)).toBe(2_000);
      });

      it('maps an overload to source_unavailable', async () => {
        await expectCode({ kind: 'overloaded' }, 'source_unavailable');
      });

      it('maps a server error to source_unavailable', async () => {
        await expectCode({ kind: 'server_error' }, 'source_unavailable');
      });

      it('maps a rejected key to source_unavailable with credential_rejected', async () => {
        await expectCode({ kind: 'credential_rejected' }, 'source_unavailable', 'credential_rejected');
      });

      it('maps a too long request to invalid_input with context_too_long', async () => {
        await expectCode({ kind: 'context_too_long' }, 'invalid_input', 'context_too_long');
      });
    });

    describe('an aborted signal', () => {
      it('stops a call before it starts when the signal is already aborted', async () => {
        const adapter = await opened();
        try {
          const controller = new AbortController();
          controller.abort();
          fake.reply({ kind: 'text', text: 'Hello' });
          const error = await rejection(adapter.complete(request(), ctx(controller.signal)));
          expect(error.code).toBe('cancelled');
          expect(fake.received()).toHaveLength(0);
        } finally {
          await adapter.close();
        }
      });

      it('stops a call that waits for the vendor, and closes the request', async () => {
        const adapter = await opened();
        try {
          const controller = new AbortController();
          fake.reply({ kind: 'hang' });
          const call = adapter.complete(request(), ctx(controller.signal));
          await waitFor(() => fake.received().length === 1);
          const reason = new ZelkovaError('timeout', 'The test stopped the call.');
          controller.abort(reason);
          const error = await rejection(call);
          expect(error).toBe(reason);
          await waitFor(() => fake.closedByClient() === 1);
        } finally {
          await adapter.close();
        }
      });
    });

    describe('a bad credential', () => {
      it('fails open with source_unavailable when the vendor rejects the key', async () => {
        fake.reset();
        const adapter = await make();
        const error = await rejection(adapter.open(`${fake.credential}-wrong`));
        expect(error.code).toBe('source_unavailable');
        await adapter.close();
      });

      it('fails open with source_unavailable when the key is missing', async () => {
        fake.reset();
        const adapter = await make();
        const error = await rejection(adapter.open(null));
        expect(error.code).toBe('source_unavailable');
        await adapter.close();
      });
    });
  });
}

/** Waits until the condition is true, for at most five seconds. */
async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('The condition did not become true in five seconds.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
