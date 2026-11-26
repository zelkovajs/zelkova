import type { z } from 'zod';

import type { Permission } from '@zelkovajs/contracts';

// The types in this file are copied from SPECS.md, section "LLM provider", part
// "2. Public interface". Milestone 1 builds a part of that interface. `forChat`, `models`
// and `admin` of `LlmProvider` arrive in milestones 3 and 4.

/**
 * `ModelToolOptions['approval']` of the tools module. The tools module (issue #16) owns
 * this type. Until the tool loop arrives in milestone 3, the LLM provider holds this copy.
 */
export interface ModelToolApproval {
  from?: { permission: Permission; excludeStarter?: boolean };
}

export interface GenerateRequest<S extends z.ZodTypeAny | undefined = undefined> {
  model?: string;                     // a registered name; default llm.defaultModel
  instructions: string;               // the system prompt
  input: unknown;                     // a string, or JSON-serializable data sent as JSON
  tools?: readonly string[];          // registry names offered to the model; refused until milestone 3
  approval?: ModelToolApproval;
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

/**
 * `AdapterCallContext` and `AdapterLifecycle` of `@zelkovajs/data`. The tools and data
 * module (issue #16) owns these types. Until it merges, the LLM provider holds this copy.
 */
export interface AdapterCallContext {
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
}

/** Common to every outbound adapter. The LLM provider calls open and close for a model adapter. */
export interface AdapterLifecycle {
  /** Called with the secret named in the adapter's `credentials`, or null. */
  open(credential: string | null): Promise<void>;
  close(): Promise<void>;
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; callId: string; content: string; isError: boolean };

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
  content: ContentPart[];             // text and tool_call parts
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
