import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { SecretReadResult, SecretStoreAdapter, SecretStoreModule } from '@zelkovajs/adapter-kit/contracts';

import { ZelkovaError } from '../contracts/index.js';

import { DATABASE_SECRET_STORE } from './database-secret-store.js';

type Env = Readonly<Record<string, string | undefined>>;

/** The variable that selects the secret store adapter. */
export const SECRET_STORE_SETTING = 'ZELKOVA_SECRET_STORE';

/**
 * The secret store of an instance: an adapter, or `database` for the `database` store.
 * The system store makes the `database` store when it opens, because the store needs
 * the data keys.
 */
export type SecretStoreChoice = SecretStoreAdapter | typeof DATABASE_SECRET_STORE;

/**
 * The package of each secret store that the core does not keep. The core keeps `database` and `env`.
 * SPECS.md, section "System store", part "4. Behavior", states the rules.
 */
export const SECRET_STORE_PACKAGES: Readonly<Record<string, string>> = { '1password': '@zelkovajs/secrets-op' };

/** The text of the known secret stores in a message: "database, env or 1password". */
export const KNOWN_SECRET_STORES = ((ids: string[]) => `${ids.slice(0, -1).join(', ')} or ${ids.at(-1)}`)([
  DATABASE_SECRET_STORE,
  'env',
  ...Object.keys(SECRET_STORE_PACKAGES),
]);

/** The form of a reference of the `env` store: the name of an environment variable. */
export const ENV_SECRET_REF = /^ZELKOVA_SECRET__[A-Z0-9_]+$/;

/**
 * The `env` secret store, for `zelkova dev` and the tests. A reference is the name of an
 * environment variable that matches `ENV_SECRET_REF`, for example `ZELKOVA_SECRET__CRM_DB`.
 * The store reads `env` once, now. An instance refuses it when `NODE_ENV` is `production`.
 */
export function envSecretStore(env: Env): SecretStoreAdapter {
  const snapshot = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (ENV_SECRET_REF.test(name) && value !== undefined) snapshot.set(name, value);
  }
  return {
    id: 'env',
    validate(ref) {
      if (typeof ref !== 'string' || !ENV_SECRET_REF.test(ref)) {
        throw new ZelkovaError(
          'invalid_input',
          'A reference of the env secret store is the name of an environment variable that starts with ZELKOVA_SECRET__, ' +
            'for example ZELKOVA_SECRET__CRM_DB. Use capital letters, digits and "_" only.',
          { ref },
        );
      }
    },
    async read(refs) {
      const result = new Map<string, SecretReadResult>();
      for (const ref of refs) {
        const value = snapshot.get(ref);
        result.set(
          ref,
          value === undefined
            ? { error: new ZelkovaError('not_found', `The environment variable ${ref} is not set.`, { ref }) }
            : { value },
        );
      }
      return result;
    },
    async revision() {
      return 'env';
    },
    status: () => ({ state: 'ok', code: null, at: null }),
  };
}

/**
 * Reads `ZELKOVA_SECRET_STORE` and makes the secret store. An unset variable means
 * `database`, also in production. For a store of a package, it imports the package from
 * the project in `cwd`. The store connects to nothing.
 * @throws {ZelkovaError} with the code `invalid_input` for the `env` store when `NODE_ENV`
 *   is `production`, for an unknown store, or for a project that lacks the package.
 */
export async function readSecretStore(env: Env, cwd: string): Promise<SecretStoreChoice> {
  const id = env[SECRET_STORE_SETTING] || DATABASE_SECRET_STORE;
  if (id === DATABASE_SECRET_STORE) return DATABASE_SECRET_STORE;
  if (id === 'env') {
    if (env['NODE_ENV'] === 'production') {
      throw new ZelkovaError(
        'invalid_input',
        `${SECRET_STORE_SETTING} is "env", and NODE_ENV is "production". ` +
          'The env store keeps each credential beside the process in plain text. Use database or 1password in production.',
        { setting: SECRET_STORE_SETTING },
      );
    }
    return envSecretStore(env);
  }
  const name = Object.hasOwn(SECRET_STORE_PACKAGES, id) ? SECRET_STORE_PACKAGES[id] : undefined;
  if (name === undefined) {
    throw new ZelkovaError('invalid_input', `${SECRET_STORE_SETTING} "${id}" is not known. Use ${KNOWN_SECRET_STORES}.`, {
      setting: SECRET_STORE_SETTING,
    });
  }
  let url: string;
  try {
    url = pathToFileURL(createRequire(join(cwd, 'package.json')).resolve(name)).href;
  } catch (error) {
    throw new ZelkovaError(
      'invalid_input',
      `${SECRET_STORE_SETTING} is "${id}", but the project has no package ${name}. Install it: pnpm add ${name}`,
      { setting: SECRET_STORE_SETTING },
      { cause: error },
    );
  }
  const loaded = (await import(url)) as { secretStore?: Partial<SecretStoreModule> };
  const module = loaded.secretStore;
  if (module?.kind !== id || typeof module.create !== 'function') {
    throw new ZelkovaError('invalid_input', `The package ${name} does not export a secret store of the kind "${id}".`, {
      setting: SECRET_STORE_SETTING,
    });
  }
  return module.create({ env });
}
