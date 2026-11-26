import type { ModelAdapter, ModelConfig } from './types.js';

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
