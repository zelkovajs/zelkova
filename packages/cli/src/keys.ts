import { StartupError, resetApplication, rewrapApplication } from '@zelkovajs/core';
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

export const KEYS_RESET_USAGE = `Usage: zelkova keys reset [--confirm-data-loss]

Lets Zelkova start again on a database after a lost master key. Use it only when
nobody can unwrap a data key any more, for example after a destroyed key version.

Give the new master key in the usual variables: ZELKOVA_MASTER_KEY_PROVIDER, and
ZELKOVA_MASTER_KEY or ZELKOVA_MASTER_KEY_REF. Stop each instance first.

Without --confirm-data-loss, the command lists the lost data keys and what it will
change. It changes nothing. With --confirm-data-loss, the command:
  - cancels each unfinished run whose input a lost data key encrypts;
  - marks each chat outbox item that a lost data key encrypts as delivered;
  - marks each lost data key, and makes a new data key with the new master key;
  - gives each internal key that a lost data key encrypts a new value;
  - writes a keys.reset admin entry.

The plain records stay. Each value that a lost data key encrypts stays unreadable, and
a read of it fails with non_retryable. Each person signs in again.

The command changes nothing while an instance runs, while the key service does not
answer, while a master key still unwraps each data key, or while a different master
key still unwraps a data key. Then use zelkova keys rewrap.`;

const KEYS_USAGE = `${KEYS_REWRAP_USAGE}\n\n${KEYS_RESET_USAGE}`;

/** `zelkova keys <command>`: `rewrap` or `reset`. */
export async function keysCommand(args: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === 'help' || sub === '--help') {
    context.print(KEYS_USAGE);
    return sub === undefined ? 2 : 0;
  }
  if (sub === 'reset') return reset(rest, context);
  if (sub === 'rewrap' && rest.includes('--help')) {
    context.print(KEYS_REWRAP_USAGE);
    return 0;
  }
  if (sub !== 'rewrap') {
    throw new StartupError(1, [`zelkova keys does not know the command "${sub}".\n\n${KEYS_USAGE}`]);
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

/** `zelkova keys reset`. Without `--confirm-data-loss`, it changes nothing and exits with 1. */
async function reset(args: readonly string[], context: CliContext): Promise<number> {
  if (args.includes('--help')) {
    context.print(KEYS_RESET_USAGE);
    return 0;
  }
  const unknown = args.filter((arg) => arg !== '--confirm-data-loss');
  if (unknown.length > 0) {
    throw new StartupError(1, [`zelkova keys reset does not know: ${unknown.join(' ')}.\n\n${KEYS_RESET_USAGE}`]);
  }
  const confirm = args.includes('--confirm-data-loss');
  const { config, access } = await bootstrap(context);
  const report = await resetApplication({
    config,
    access,
    confirm,
    cwd: context.cwd,
    env: context.env,
    out: context.out ?? (() => {}),
  });
  const target = `${access.masterKeyProvider.id} ${access.masterKeyProvider.keyRef}`;
  context.print(`Nobody can unwrap these ${report.lost.length} data key(s). Each value that they encrypt is lost:`);
  for (const key of report.lost) context.print(`  ${key.id} (${key.masterKeyProvider} ${key.masterKeyRef}): ${key.reason}`);
  const runs = `${report.runs.length} unfinished run(s)`;
  const internal = report.internalKeys.length > 0 ? report.internalKeys.join(', ') : 'none';
  if (!report.changed) {
    context.print(`The command will cancel ${runs} with the reason keys-reset, and mark ${report.outboxItems} chat outbox item(s) as delivered.`);
    context.print(`It will give a new value to these internal keys: ${internal}. The master key ${target} will wrap each new data key.`);
    context.print('The command changed nothing. To make the change, run: zelkova keys reset --confirm-data-loss');
    return 1;
  }
  context.print(`Cancelled ${runs}. Marked ${report.outboxItems} chat outbox item(s) as delivered.`);
  context.print(`Gave a new value to these internal keys: ${internal}.`);
  if (report.newDataKey !== null) context.print(`The master key ${target} wraps the new data key ${report.newDataKey}.`);
  context.print('Start the instances with this master key. Each person signs in again.');
  context.print('Run zelkova accounts reset-factors for each person with a TOTP factor.');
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
