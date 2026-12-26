import { adapterMetaOf, isBrowserAdapter, isZodSchema } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterKind, BrowserConnectionAdapter, ConfiguredAdapter, DataAdapter, FileAdapter } from '@zelkovajs/adapter-kit/contracts';

import { ZelkovaError, isValidName } from '../contracts/index.js';
import type { ConnectionBinding } from '../access/index.js';

// `@zelkovajs/adapter-kit` owns the contracts of an adapter and the decorators, so the
// core reads the kind that each decorator records. This file exports the contracts
// again for the other files of the core. `AdapterDefinition`, `defineAdapters` and
// `AdapterRegistry` are additions to the public interface of the data module.
export { DatabaseAdapter, StorageAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
export type {
  AdapterCallContext,
  AdapterClass,
  AdapterDescription,
  AdapterKind,
  AdapterLifecycle,
  AdapterOperation,
  ConfiguredAdapter,
  DataAdapter,
  FileAdapter,
  FileInfo,
  FileObject,
} from '@zelkovajs/adapter-kit/contracts';

/** One adapter after the startup checks. */
export interface AdapterDefinition {
  name: string;
  kind: AdapterKind;
  /** The value of `kind` in the decorator, for example `postgres`. */
  system: string;
  secret: string | null;
}

/** The adapters of the application, by name. */
export interface AdapterRegistry {
  get(name: string): AdapterDefinition | undefined;
  all(): readonly AdapterDefinition[];
  /**
   * One binding for each adapter. Give them to `createAccess` as `bindings`. Each open
   * of a browser adapter calls `bindBrowser` on the new instance, just before `open`.
   */
  bindings(bindBrowser?: BindBrowser): readonly ConnectionBinding[];
}

/** Gives a new browser adapter instance its port and its worker: `bind` at startup step 6. */
export type BindBrowser = (connection: string, instance: BrowserConnectionAdapter) => void;

/**
 * Runs the startup checks for the adapters, and makes one `ConnectionBinding` for each adapter.
 * @throws {ZelkovaError} with the code `invalid_input` if a check finds a problem.
 *   `details.problems` lists each problem. The instance then does not start.
 */
export function defineAdapters(adapters: Readonly<Record<string, ConfiguredAdapter>>): AdapterRegistry {
  const problems: string[] = [];
  const byName = new Map<string, AdapterDefinition>();
  const bindings: Array<(bindBrowser: BindBrowser | undefined) => ConnectionBinding> = [];

  for (const [name, configured] of Object.entries(adapters)) {
    if (!isValidName(name)) {
      problems.push(`The adapter name "${name}" does not match ^[a-z][a-z0-9_-]{0,62}$.`);
      continue;
    }
    const target = configured?.adapter;
    const meta = typeof target === 'function' ? adapterMetaOf(target) : undefined;
    if (meta === undefined) {
      problems.push(`The adapter "${name}" has a class with no @DatabaseAdapter or @StorageAdapter decorator.`);
      continue;
    }
    const credentials = (configured.config as { credentials?: unknown } | null | undefined)?.credentials;
    if (credentials !== undefined && (typeof credentials !== 'string' || !isValidName(credentials))) {
      problems.push(`The adapter "${name}" has credentials that are not a valid secret name.`);
      continue;
    }
    const secret = credentials === undefined ? null : `connection.${credentials}`;
    const definition: AdapterDefinition = { name, kind: meta.kind, system: meta.system, secret };
    byName.set(name, definition);
    const browser = isBrowserAdapter(target);
    bindings.push((bindBrowser) => ({
      adapter: name,
      kind: meta.system,
      secret,
      describe(open) {
        // An unavailable adapter has no open instance. A constructor does not connect, so a new instance can answer.
        const instance = (open ?? new target(configured.config)) as DataAdapter | FileAdapter;
        const described = instance.describe?.();
        return {
          type: meta.kind,
          source: described === undefined ? null : [...described.source],
          operations:
            meta.kind === 'storage'
              ? null
              : Object.entries((instance as DataAdapter).operations()).map(([operation, { effect }]) => ({
                  name: operation,
                  effect,
                  statement: described?.statements?.[operation] ?? null,
                })),
        };
      },
      async open(credential) {
        const instance = new target(configured.config);
        if (meta.kind === 'database') checkOperations(name, instance as DataAdapter);
        else checkFileMethods(name, instance as FileAdapter);
        if (browser) {
          if (typeof (instance as Partial<BrowserConnectionAdapter>).bind !== 'function') {
            throw new ZelkovaError('internal', `The browser adapter "${name}" has no method "bind".`, { adapter: name, method: 'bind' });
          }
          // The key of `browser.drivers` is the connection name, which can differ from the adapter name.
          bindBrowser?.((configured.config as { connection: string }).connection, instance as BrowserConnectionAdapter);
        }
        await instance.open(credential);
        return instance;
      },
      async close(instance) {
        await (instance as DataAdapter | FileAdapter).close();
      },
    }));
  }

  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The adapters have problems:\n- ${problems.join('\n- ')}`, { problems });
  }
  const all = [...byName.values()];
  return {
    get: (name) => byName.get(name),
    all: () => all,
    bindings: (bindBrowser) => bindings.map((binding) => binding(bindBrowser)),
  };
}

/**
 * Checks that the adapter lists each operation with an input schema and an effect.
 * Access management then marks a failed adapter unavailable.
 */
function checkOperations(name: string, instance: DataAdapter): void {
  const operations = instance.operations();
  for (const [operation, spec] of Object.entries(operations)) {
    const valid =
      isZodSchema(spec?.input) &&
      (spec.output === undefined || isZodSchema(spec.output)) &&
      (spec.effect === 'read' || spec.effect === 'write');
    if (!valid) {
      throw new ZelkovaError('internal', `The adapter "${name}" lists the operation "${operation}" with no valid input schema or effect.`, {
        adapter: name,
        operation,
      });
    }
  }
}

/** Checks that a storage adapter has each method of `FileAdapter`. Access management then marks a failed adapter unavailable. */
function checkFileMethods(name: string, instance: FileAdapter): void {
  for (const method of ['get', 'put', 'list', 'delete', 'open', 'close'] as const) {
    if (typeof instance[method] !== 'function') {
      throw new ZelkovaError('internal', `The storage adapter "${name}" has no method "${method}".`, { adapter: name, method });
    }
  }
}
