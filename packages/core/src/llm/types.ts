import type { z } from 'zod';

import type { ModelImage } from '@zelkovajs/adapter-kit/contracts';

import type { Permission } from '../contracts/index.js';

// The types in this file are the public interface of the LLM provider. `LlmProvider`
// itself is in `provider.ts`. The types of a model adapter are in
// `@zelkovajs/adapter-kit/contracts`.

export interface GenerateRequest<S extends z.ZodTypeAny | undefined = undefined> {
  model?: string;                     // a registered name; default llm.defaultModel
  instructions: string;               // the system prompt
  input: unknown;                     // a string, or JSON-serializable data sent as JSON
  images?: readonly ModelImage[];     // the model reads them before the input; refused for a model without image support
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
