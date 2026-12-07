import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { KeyProviderModule } from '@zelkovajs/adapter-kit/contracts';

import { ZelkovaError } from '../contracts/index.js';

import type { MasterKeyProvider } from './types.js';

/**
 * The package of each key provider that the core does not keep. The core keeps `env`.
 * SPECS.md, section "System store", part "4. Behavior", states the rules.
 */
export const KEY_PROVIDER_PACKAGES: Readonly<Record<string, string>> = { 'gcp-kms': '@zelkovajs/key-gcp-kms' };

/** The text of the known providers in a message: "env or gcp-kms". */
export const KNOWN_KEY_PROVIDERS = ['env', ...Object.keys(KEY_PROVIDER_PACKAGES)].join(' or ');

/**
 * Imports the package of the provider `id` from the project in `cwd`, and makes the
 * provider with the value of `refSetting`. The core does not depend on the package,
 * so it resolves the package from the project root, not from itself. The provider
 * connects to nothing.
 * @throws {ZelkovaError} with the code `invalid_input` if the provider is not known,
 *   if the project lacks the package, or if the package refuses the key reference.
 */
export async function loadKeyProvider(options: {
  id: string;
  setting: string;
  refSetting: string;
  keyRef: string | undefined;
  cwd: string;
}): Promise<MasterKeyProvider> {
  const { id, setting, refSetting, cwd } = options;
  const name = Object.hasOwn(KEY_PROVIDER_PACKAGES, id) ? KEY_PROVIDER_PACKAGES[id] : undefined;
  if (name === undefined) {
    throw new ZelkovaError('invalid_input', `${setting} "${id}" is not known. Use ${KNOWN_KEY_PROVIDERS}.`, { setting });
  }
  let url: string;
  try {
    url = pathToFileURL(createRequire(join(cwd, 'package.json')).resolve(name)).href;
  } catch (error) {
    throw new ZelkovaError(
      'invalid_input',
      `${setting} is "${id}", but the project has no package ${name}. Install it: pnpm add ${name}`,
      { setting },
      { cause: error },
    );
  }
  const loaded = (await import(url)) as { keyProvider?: Partial<KeyProviderModule> };
  const module = loaded.keyProvider;
  if (module?.kind !== id || typeof module.create !== 'function') {
    throw new ZelkovaError('invalid_input', `The package ${name} does not export a key provider of the kind "${id}".`, { setting });
  }
  return module.create({ keyRef: options.keyRef, setting: refSetting });
}
