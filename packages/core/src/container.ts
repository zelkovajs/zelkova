import 'reflect-metadata';

import { ZelkovaError } from './contracts/index.js';
import { LlmClient } from './llm/index.js';
import { workflowOptionsOf } from './runtime/index.js';

import type { Constructor } from './module.js';

/** The message part that names the compiler settings that decorator metadata needs. */
export const METADATA_SETTINGS =
  'Compile the application with the TypeScript settings experimentalDecorators and emitDecoratorMetadata, with tsc or SWC. ' +
  'A runner built on esbuild, such as tsx, drops the metadata.';

export interface ContainerOptions {
  workflows: readonly Constructor[];
  providers: readonly Constructor[];
  /** The data context classes. A workflow or a provider cannot inject them. */
  contexts: readonly object[];
  /** The adapter classes. Nothing injects them. */
  adapters: readonly object[];
  /** False if the application module registers no model. A workflow then cannot inject LlmClient. */
  hasModels: boolean;
}

/**
 * The dependency injection container of SPECS.md, section "Application, configuration,
 * and command line", part "4. Behavior". It makes one instance of each class, and it
 * fills each constructor parameter by the type in the decorator metadata.
 *
 * Milestone 1 injects into workflows and providers only. The data module makes the
 * data contexts, and class tools arrive in milestone 2.
 */
export class Container {
  private readonly workflows: ReadonlySet<object>;
  private readonly providers: ReadonlySet<object>;
  private readonly contexts: ReadonlySet<object>;
  private readonly adapters: ReadonlySet<object>;
  private readonly hasModels: boolean;
  private readonly instances = new Map<object, unknown>();
  private llm: (() => LlmClient) | null = null;

  constructor(options: ContainerOptions) {
    this.workflows = new Set(options.workflows);
    this.providers = new Set(options.providers);
    this.contexts = new Set(options.contexts);
    this.adapters = new Set(options.adapters);
    this.hasModels = options.hasModels;
  }

  /**
   * Checks each workflow and provider: the metadata exists, each dependency is one that
   * the kind of the class may have, and no providers depend on each other in a circle.
   * Returns each problem. The check makes no instance.
   */
  check(): string[] {
    const problems: string[] = [];
    for (const provider of this.providers) {
      if (typeof provider !== 'function') problems.push(`The providers list holds ${String(provider)}, which is not a class.`);
    }
    if (problems.length > 0) return problems;

    // The first class with no metadata stops the other checks of that class only.
    let metadataReported = false;
    for (const target of [...this.workflows, ...this.providers]) {
      const types = this.parameterTypes(target);
      if (types === null) {
        if (!metadataReported) {
          metadataReported = true;
          problems.push(
            `${this.label(target)} has constructor parameters that carry no types. ${METADATA_SETTINGS}` +
              (this.providers.has(target) ? ' Also put @Injectable() on each provider that has constructor parameters.' : ''),
          );
        }
        continue;
      }
      const isWorkflow = this.workflows.has(target);
      types.forEach((type, index) => {
        if (isWorkflow && type === LlmClient && !this.hasModels) {
          problems.push(`${this.label(target)} asks for LlmClient, but the application module registers no model. Add a model to the models field.`);
          return;
        }
        const allowed = isWorkflow ? type === LlmClient || this.providers.has(type as object) : this.providers.has(type as object);
        if (allowed) return;
        const rule = isWorkflow
          ? 'A workflow may inject only LlmClient and providers.'
          : 'A provider may inject only other providers. It cannot reach data or models.';
        problems.push(`${this.label(target)} asks for ${this.describe(type)} in constructor parameter ${index}. ${rule}`);
      });
    }
    problems.push(...this.circles());
    return problems;
  }

  /** Gives the container the LLM client. The LLM provider starts after the checks. */
  provideLlm(client: () => LlmClient): void {
    this.llm = client;
  }

  /** The one instance of a workflow or a provider. The container makes it at the first call. */
  get<T>(target: Constructor<T>): T {
    return this.resolve(target, []) as T;
  }

  private resolve(target: object, path: readonly object[]): unknown {
    if (target === LlmClient) {
      if (this.llm === null) {
        throw new ZelkovaError('internal', 'The application module registers no model, so no LlmClient exists. Add a model to the models field.');
      }
      return this.llm();
    }
    const existing = this.instances.get(target);
    if (existing !== undefined) return existing;
    if (path.includes(target)) throw new ZelkovaError('internal', `The providers depend on each other in a circle: ${this.circle([...path, target])}.`);
    const types = this.parameterTypes(target) ?? [];
    const args = types.map((type) => this.resolve(type as object, [...path, target]));
    const instance: unknown = new (target as new (...a: unknown[]) => unknown)(...args);
    this.instances.set(target, instance);
    return instance;
  }

  /** The constructor parameter types, or `null` if the class has parameters but no metadata. */
  private parameterTypes(target: object): readonly unknown[] | null {
    const types = Reflect.getMetadata('design:paramtypes', target) as unknown[] | undefined;
    if (types !== undefined) return types;
    return (target as { length: number }).length === 0 ? [] : null;
  }

  private circles(): string[] {
    const problems: string[] = [];
    const done = new Set<object>();
    const visit = (target: object, path: object[]): void => {
      if (done.has(target)) return;
      const at = path.indexOf(target);
      if (at >= 0) {
        problems.push(`The providers depend on each other in a circle: ${this.circle([...path.slice(at), target])}.`);
        return;
      }
      for (const type of this.parameterTypes(target) ?? []) {
        if (this.providers.has(type as object)) visit(type as object, [...path, target]);
      }
      done.add(target);
    };
    for (const provider of this.providers) visit(provider, []);
    return problems;
  }

  private circle(path: readonly object[]): string {
    return path.map((target) => (target as { name?: string }).name ?? 'anonymous').join(' -> ');
  }

  private label(target: object): string {
    const name = (target as { name?: string }).name ?? 'anonymous';
    if (this.workflows.has(target)) {
      const workflow = workflowOptionsOf(target)?.name;
      return typeof workflow === 'string' ? `The workflow "${workflow}" (class ${name})` : `The workflow class ${name}`;
    }
    return `The provider ${name}`;
  }

  private describe(type: unknown): string {
    if (type === undefined || type === Object || type === String || type === Number || type === Boolean || type === Array) {
      return 'a value with no class type, such as an interface or a primitive';
    }
    const name = (type as { name?: string }).name ?? 'anonymous';
    if (type === LlmClient) return 'LlmClient';
    if (this.contexts.has(type as object)) return `the data context ${name}`;
    if (this.adapters.has(type as object)) return `the adapter ${name}`;
    if (this.workflows.has(type as object)) return `the workflow class ${name}`;
    return `the class ${name}, which is not in the providers list,`;
  }
}
