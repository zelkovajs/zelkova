import { StartupError } from './errors.js';
import { moduleOptionsOf } from './module.js';
import type { ZelkovaModuleOptions } from './module.js';

// A command of the CLI reads the application module through the entry file, as
// `zelkova start` does. The entry file calls `Zelkova.create`, and then `start`. While
// `readApplicationModule` runs, `Zelkova.create` stops before step 1, so the entry file
// opens nothing. The application can load its own copy of this package, so the marker
// is a global symbol, and the check reads a field, not a class.

const READING = Symbol.for('zelkova.core.readApplicationModule');

/** `Zelkova.create` throws this error while `readApplicationModule` runs. */
interface ModuleRead extends Error {
  zelkovaModule: ZelkovaModuleOptions;
}

function isModuleRead(error: unknown): error is ModuleRead {
  return typeof error === 'object' && error !== null && typeof (error as { zelkovaModule?: unknown }).zelkovaModule === 'object';
}

/**
 * Calls `load`, which imports the entry file of the application. Returns the options
 * of the application module that the entry file gives to `Zelkova.create`. The
 * application does not start.
 * @throws {StartupError} with the exit code 2 if the entry file does not call `Zelkova.create`.
 */
export async function readApplicationModule(load: () => Promise<unknown>): Promise<ZelkovaModuleOptions> {
  const scope = globalThis as Record<symbol, unknown>;
  scope[READING] = true;
  try {
    await load();
  } catch (error) {
    // A second import of the same entry file gives the first error again. That error
    // holds the options, so the second read also works.
    if (isModuleRead(error)) return error.zelkovaModule;
    throw error;
  } finally {
    delete scope[READING];
  }
  throw new StartupError(2, ['The entry file did not call Zelkova.create.']);
}

/**
 * `Zelkova.create` calls this function first. While `readApplicationModule` runs, it
 * throws the error that holds the module options. Otherwise it does nothing.
 */
export function stopIfReading(appModule: object): void {
  if ((globalThis as Record<symbol, unknown>)[READING] !== true) return;
  const options = moduleOptionsOf(appModule);
  if (options === undefined) {
    const name = (appModule as { name?: string }).name ?? 'anonymous';
    throw new StartupError(2, [`The class ${name} has no @ZelkovaModule decorator.`]);
  }
  const error = new Error('Zelkova.create read the application module, and the application did not start.') as ModuleRead;
  error.zelkovaModule = options;
  throw error;
}
