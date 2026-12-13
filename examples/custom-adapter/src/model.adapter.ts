import { ModelAdapterKind, ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, ConfigurableModel, ModelAdapter, ModelConfig, ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';

import { ServiceClient } from './service.js';

// #region config
/** The configuration of `ExampleModel`. `ModelConfig` adds `credentials` and `price`. */
export interface ExampleModelConfig extends ModelConfig {
  /** The base URL of the service API. */
  baseUrl: string;
  /** The model ID of the service, for example `example-large`. */
  model: string;
}
// #endregion config

/** The reply of `POST /v1/complete`. */
interface CompleteReply {
  text: string;
  stopReason: 'end' | 'max_tokens';
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
}

// #region adapter
/** A model adapter for the model of the example service. */
@ModelAdapterKind({ kind: 'example' })
export class ExampleModel implements ModelAdapter {
  /** `@ModelAdapterKind` adds this method. TypeScript does not see it, so the class declares it. */
  declare static configure: ConfigurableModel<ExampleModelConfig>['configure'];

  readonly capabilities = { tools: false, structuredOutput: true, contextTokens: 128_000 };
  #client: ServiceClient | null = null;

  constructor(private readonly config: ExampleModelConfig) {}

  async open(credential: string | null): Promise<void> {
    this.#client = await ServiceClient.open(this.config, credential);
  }

  async close(): Promise<void> {
    this.#client = null;
  }

  /** Sends one request to the model. The LLM provider runs the tool loop and the retries. */
  async complete(request: ModelRequest, ctx: AdapterCallContext): Promise<ModelResponse> {
    const client = this.#client;
    if (client === null) throw new ZelkovaError('source_unavailable', 'The example model is not open.');
    if (request.tools !== undefined && request.tools.length > 0) {
      throw new ZelkovaError('invalid_input', 'The example model does not support tools.');
    }
    const body = {
      model: this.config.model,
      system: request.system,
      messages: request.messages.map((message) => ({
        role: message.role,
        text: message.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
      })),
      maxOutputTokens: request.maxOutputTokens,
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      // The service supports structured output, so the adapter sends the schema. An
      // adapter with `structuredOutput: false` must not send it.
      ...(request.responseSchema !== undefined ? { responseSchema: request.responseSchema } : {}),
    };
    const reply = (await client.json(
      { method: 'POST', path: '/v1/complete', body: JSON.stringify(body), contentType: 'application/json' },
      ctx,
    )) as CompleteReply;
    return {
      content: [{ type: 'text', text: reply.text }],
      stopReason: reply.stopReason,
      usage: reply.usage,
    };
  }
}
// #endregion adapter
