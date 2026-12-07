import { StartupError, rewrapApplication } from '@zelkovajs/core';
import { readNewMasterKeyProvider } from '@zelkovajs/core/internal';
import type { MasterKeyProvider } from '@zelkovajs/core/internal';

import type { CliContext } from './context.js';
import { bootstrap } from './store.js';

export const KEYS_REWRAP_USAGE = `Usage: zelkova keys rewrap

Wraps each data key with a new master key. No encrypted row changes.

The old master key is the master key that wraps the data keys now. Give it in the
usual variables:
  ZELKOVA_MASTER_KEY_PROVIDER    The provider. The default is env.
  ZELKOVA_MASTER_KEY             The key, 32 bytes in Base64, for the env provider.
  ZELKOVA_MASTER_KEY_REF         The resource name of the CryptoKey, for gcp-kms.

Give the new master key in the same variables with NEW_ after ZELKOVA_:
  ZELKOVA_NEW_MASTER_KEY_PROVIDER
  ZELKOVA_NEW_MASTER_KEY
  ZELKOVA_NEW_MASTER_KEY_REF

The command changes all the data keys in one transaction. If a step fails, each data
key stays as it was. A run that changes a data key writes a keys.rewrap admin
entry in the same transaction. After a success, put the new key in the ZELKOVA_MASTER_KEY
variables of each instance, and restart each instance.`;

/** `zelkova keys <command>`. Only `rewrap` exists. */
export async function keysCommand(args: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === 'help' || sub === '--help' || (sub === 'rewrap' && rest.includes('--help'))) {
    context.print(KEYS_REWRAP_USAGE);
    return sub === undefined ? 2 : 0;
  }
  if (sub !== 'rewrap') {
    throw new StartupError(1, [`zelkova keys does not know the command "${sub}".\n\n${KEYS_REWRAP_USAGE}`]);
  }
  if (rest.length > 0) {
    throw new StartupError(1, [`zelkova keys rewrap takes no arguments: ${rest.join(' ')}.\n\n${KEYS_REWRAP_USAGE}`]);
  }

  const { access } = await bootstrap(context);
  const newProvider = await readNewKey(context);
  const result = await rewrapApplication({
    access,
    newMasterKeyProvider: newProvider,
    env: context.env,
    out: context.out ?? (() => {}),
  });
  const target = `${newProvider.id} ${newProvider.keyRef}`;
  if (result.rewrapped.length === 0) {
    context.print(`No data key changed. The master key ${target} wraps all ${result.alreadyRewrapped.length} data key(s).`);
  } else {
    context.print(`Rewrapped ${result.rewrapped.length} data key(s) with the master key ${target}:`);
    for (const id of result.rewrapped) context.print(`  ${id}`);
  }
  context.print('Put the new key in the ZELKOVA_MASTER_KEY variables of each instance, and restart each instance.');
  return 0;
}

/**
 * Reads the new master key from the `ZELKOVA_NEW_MASTER_KEY` variables.
 * @throws {StartupError} with the exit code 2 if a variable is missing or not valid.
 */
async function readNewKey(context: CliContext): Promise<MasterKeyProvider> {
  try {
    return await readNewMasterKeyProvider(context.env, context.cwd);
  } catch (error) {
    throw new StartupError(1, [(error as Error).message], { cause: error });
  }
}
