import type { RoleDefinition } from './access/index.js';
import type { ContextClass } from './data/index.js';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { ConfiguredModel } from '@zelkovajs/adapter-kit/contracts';
import type { WorkflowClass } from './runtime/index.js';
import type { SqlMigration } from './store/index.js';
import type { ToolDefinition } from './tools/index.js';

// `ZelkovaModuleOptions` follows SPECS.md, section "Application, configuration, and
// command line", part "2. Public interface". `tools` holds `fromOperation` tools and
// `@Tool` classes. `contexts` holds `@DataContext` classes, and `fileContext` returns
// such a class.

/** A class that the container can create. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a class can take any constructor parameters, for injection.
export type Constructor<T = object> = abstract new (...args: any[]) => T;

export interface ZelkovaModuleOptions {
  /** The `@Workflow` classes. */
  workflows?: readonly WorkflowClass[];
  /** The tool registry: the export of the registry file. It holds `fromOperation` tools and `@Tool` classes. */
  tools?: readonly ToolDefinition[];
  /** The roles file: the value of `defineRoles`. */
  roles?: Readonly<Record<string, RoleDefinition>>;
  /** The `@DataContext` classes, and the classes that `fileContext` returns. */
  contexts?: readonly ContextClass[];
  /** Adapter name to `Adapter.configure({...})`. A config value can be a `setting('app.*')`. */
  adapters?: Readonly<Record<string, ConfiguredAdapter>>;
  /** Model name to `ModelAdapter.configure({...})`. A config value can be a `setting('app.*')`. */
  models?: Readonly<Record<string, ConfiguredModel>>;
  /** Plain classes that workflows and other providers may inject. */
  providers?: readonly Constructor[];
  /**
   * The migrations of the application for the system store. `zelkova migrate` applies
   * them with the migrations of Zelkova. A PostgreSQL adapter has its own `migrations`
   * for its own database. The spec names no such field, so it is an addition.
   */
  migrations?: readonly SqlMigration[];
}

const MODULES = new WeakMap<object, ZelkovaModuleOptions>();

/** Marks a class as the application module. `Zelkova.create` reads the options. */
export function ZelkovaModule(options: ZelkovaModuleOptions): ClassDecorator {
  return (target) => {
    MODULES.set(target, options);
  };
}

/** The options of a class that `@ZelkovaModule` decorated, or `undefined` for each other class. */
export function moduleOptionsOf(target: object): ZelkovaModuleOptions | undefined {
  return MODULES.get(target);
}

/**
 * Marks a provider class, so that TypeScript records the types of its constructor
 * parameters. TypeScript records them only for a decorated class. A provider with no
 * constructor parameters does not need it. The spec names no such decorator, so it is
 * an addition.
 */
export function Injectable(): ClassDecorator {
  return () => {};
}
