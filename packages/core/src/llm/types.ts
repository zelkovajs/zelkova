import type { z } from 'zod';

import type { Permission } from '../contracts/index.js';
import type { AdapterCallContext, AdapterLifecycle } from '../data/index.js';

// The types in this file are copied from SPECS.md, section "LLM provider", part
// "2. Public interface". `LlmProvider` itself is in `provider.ts`.

// `@zelkovajs/data` owns `AdapterCallContext` and `AdapterLifecycle`. This module
// exports them again, so a model adapter can import them with the LLM types.
export type { AdapterCallContext, AdapterLifecycle };

export interface GenerateRequest<S extends z.ZodTypeAny | undefined = undefined> {
  model?: string;                     // a registered name; default llm.defaultModel
  instructions: string;               // the system prompt
  input: unknown;                     // a string, or JSON-serializable data sent as JSON
  tools?: readonly string[];          // registry names offered to the model; refused until milestone 3
  approval?: { from?: { permission: Permission; excludeStarter?: boolean } }; // who may approve an action call; default the run's starter
  output?: S;                         // a zod schema for structured output
  maxTurns?: number;                  // model turns in the tool loop; default llm.defaultMaxTurns
  maxOutputTokens?: number;           // per turn; default llm.defaultMaxOutputTokens
  temperature?: number;
}

export interface Usage { inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number }

export interface GenerateResult<T> {
  text: string;                       // the final turn's text
  output: T;                          // parsed and validated when `output` was given; otherwise undefined
  model: string;
  turns: number;
  stopReason: 'end' | 'max_turns' | 'max_tokens';
  usage: Usage;                       // summed over every turn of this call
}

/** A class, not an interface, so a workflow can receive it by constructor type. */
export abstract class LlmClient {
  /** Called directly from workflow code, never inside ctx.step. `name` is unique in the run, like a step name. */
  abstract generate<S extends z.ZodTypeAny | undefined = undefined>(
    name: string,
    request: GenerateRequest<S>,
  ): Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>>;
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; callId: string; content: string; isError: boolean }
  // Only the model adapter of `vendor` reads `data`, a JSON value. The provider and the
  // runtime keep the part in its place, and do not read it.
  | { type: 'vendor'; vendor: string; data: unknown };

export interface Message { role: 'user' | 'assistant' | 'tool'; content: ContentPart[] }

export interface ModelRequest {
  system: string;
  messages: Message[];
  tools?: Array<{ name: string; description: string; inputSchema: object }>;
  responseSchema?: object;            // JSON Schema; sent only when the adapter supports it
  maxOutputTokens: number;
  temperature?: number;
}

export interface ModelResponse {
  content: ContentPart[];             // text, tool_call and vendor parts
  stopReason: 'end' | 'tool_calls' | 'max_tokens';
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
}

export interface ModelAdapter extends AdapterLifecycle {
  readonly capabilities: { tools: boolean; structuredOutput: boolean; contextTokens: number };
  complete(request: ModelRequest, ctx: AdapterCallContext): Promise<ModelResponse>;
}

/** Each adapter's configure() accepts at least these. */
export interface ModelConfig {
  credentials?: string;               // stored secret model.<credentials>
  price?: { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number }; // USD
}
