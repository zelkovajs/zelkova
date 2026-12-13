import type { AdapterCallContext, AdapterLifecycle } from './adapters.js';

// The contracts of a model adapter. SPECS.md, section "LLM provider", part "2. Public
// interface", states them. `@zelkovajs/core` imports `modelAdapterKindOf` from here, so
// the core reads the kind that `@ModelAdapterKind` records.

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

/** A model adapter class. Its constructor receives the configuration of `configure`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each adapter has its own configuration type.
export type ModelAdapterClass<C extends ModelConfig = any> = new (config: C) => ModelAdapter;

/**
 * A model adapter with its configuration: the value of `configure`. The application
 * module puts one in its `models` field for each model name.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a list of models holds adapters with different configuration types.
export interface ConfiguredModel<C extends ModelConfig = any> {
  readonly target: ModelAdapterClass<C>;
  readonly config: C;
}

/**
 * The static method that `@ModelAdapterKind` adds to an adapter class. TypeScript does
 * not see a member that a decorator adds, so a class declares it:
 * `declare static configure: ConfigurableModel<MyConfig>['configure'];`
 */
export interface ConfigurableModel<C extends ModelConfig = ModelConfig> {
  configure(config: C): ConfiguredModel<C>;
}

const KINDS = new WeakMap<object, string>();

/** Marks a class as a model adapter of a kind, such as `anthropic`, and adds the static `configure`. */
export function ModelAdapterKind(options: { kind: string }): ClassDecorator {
  return (target) => {
    KINDS.set(target, options.kind);
    if (!Object.hasOwn(target, 'configure')) {
      Object.defineProperty(target, 'configure', {
        value: (config: ModelConfig): ConfiguredModel => ({ target: target as unknown as ModelAdapterClass, config }),
        configurable: true,
        writable: true,
      });
    }
  };
}

/** The kind of a class that `@ModelAdapterKind` decorated, or `undefined` for each other class. */
export function modelAdapterKindOf(target: object): string | undefined {
  return KINDS.get(target);
}
