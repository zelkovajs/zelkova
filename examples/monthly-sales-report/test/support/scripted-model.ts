import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type { ConfigurableModel, ModelAdapter, ModelConfig, ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';
import { scriptedLlm } from '@zelkovajs/core/testing';
import type { ScriptedTurn } from '@zelkovajs/core/testing';

/** The configuration of `ScriptedModel`. */
export interface ScriptedModelConfig extends ModelConfig {
  /** The answers of the model, in order. */
  turns: ScriptedTurn[];
  /** Receives each request of the model. */
  onRequest: (request: ModelRequest) => void;
}

/**
 * A model adapter for `startTestInstance`: `scriptedLlm` in a class that the `models`
 * field of an application module takes. The adapter gives each request to `onRequest`.
 */
@ModelAdapterKind({ kind: 'scripted' })
export class ScriptedModel implements ModelAdapter {
  /** `@ModelAdapterKind` adds this method. TypeScript does not see it, so the class declares it. */
  declare static configure: ConfigurableModel<ScriptedModelConfig>['configure'];

  readonly #script: ModelAdapter;
  readonly capabilities;

  constructor(private readonly config: ScriptedModelConfig) {
    this.#script = scriptedLlm(config.turns);
    this.capabilities = this.#script.capabilities;
  }

  async open(): Promise<void> {}

  async close(): Promise<void> {}

  complete(request: ModelRequest, ctx: Parameters<ModelAdapter['complete']>[1]): Promise<ModelResponse> {
    this.config.onRequest(structuredClone(request));
    return this.#script.complete(request, ctx);
  }
}
