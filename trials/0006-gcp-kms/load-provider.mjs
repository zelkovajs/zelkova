// Trial 0006: a sketch of the code in the core that finds the key provider adapter
// before the store opens. It replaces `readMasterKeyProvider` in
// `packages/core/src/store/settings.ts`.
//
// The environment selects the provider, as SPECS.md, section "System store", part
// "6. Configuration", states. The core keeps the `env` provider. For each other
// provider, the core imports a package from the project. The core does not depend on
// that package, so it resolves the package from the project root, not from itself.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The package of each provider that is not built in. */
export const PROVIDER_PACKAGES = { 'gcp-kms': '@zelkovajs/key-gcp-kms' };

/**
 * Reads `<prefix>_PROVIDER` and `<prefix>_REF`, and returns the provider. For `env`, it
 * returns `builtIn(env[prefix])`: the core makes its own provider.
 */
export async function loadKeyProvider({ env, cwd, prefix = 'ZELKOVA_MASTER_KEY', builtIn }) {
  const setting = `${prefix}_PROVIDER`;
  const id = env[setting] || 'env';
  if (id === 'env') return builtIn(env[prefix]);
  const name = PROVIDER_PACKAGES[id];
  if (name === undefined) {
    throw new Error(`${setting} "${id}" is not known. Use env or ${Object.keys(PROVIDER_PACKAGES).join(', ')}.`);
  }
  const refSetting = `${prefix}_REF`;
  let url;
  try {
    url = pathToFileURL(createRequire(join(cwd, 'package.json')).resolve(name)).href;
  } catch (error) {
    throw new Error(`${setting} is "${id}", but the project has no package ${name}. Install it: pnpm add ${name}`, { cause: error });
  }
  const loaded = await import(url);
  const module = loaded.keyProvider;
  if (module?.kind !== id || typeof module.create !== 'function') {
    throw new Error(`The package ${name} does not export a key provider of the kind "${id}".`);
  }
  return module.create({ keyRef: env[refSetting], setting: refSetting });
}
