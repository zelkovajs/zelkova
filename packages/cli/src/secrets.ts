import { parseArgs } from 'node:util';

import { StartupError, ZelkovaError } from '@zelkovajs/core';
import { exportSecretsApplication, purgeSecretsApplication } from '@zelkovajs/core/internal';

import { USAGE } from './commands.js';
import type { CliContext } from './context.js';
import { bootstrap } from './store.js';

const silent = (): void => {};

/** A command line that is not valid. The exit code is 2. */
function usageError(message: string): StartupError {
  return new StartupError(1, [`${message}\n\n${USAGE}`]);
}

function parse(args: readonly string[], options: { out?: { type: 'string' }; force?: { type: 'boolean' } }) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: false, strict: true });
  } catch (error) {
    throw usageError((error as Error).message);
  }
}

/**
 * `zelkova secrets <command>`: `export` and `purge`, for a move of the values of the
 * table `secrets` to a different store, from v0.8.0 or from the `database` store.
 * SPECS.md, section "System store", parts "Upgrade from v0.8.0" and "A move to a
 * different store", state the steps.
 */
export async function secretsCommand(args: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'export') {
    const { values } = parse(rest, { out: { type: 'string' } }) as { values: { out?: string } };
    if (values.out === undefined || values.out === '') throw usageError('zelkova secrets export needs --out.');
    const { config, access } = await bootstrap(context);
    const { names, skipped } = await refuseAsStartup(() =>
      exportSecretsApplication({ config, access, env: context.env, file: values.out!, out: context.out ?? silent }),
    );
    context.print(`Wrote ${names.length} secret value(s) to ${values.out}:`);
    for (const name of names) context.print(`  ${name}`);
    if (skipped.length > 0) {
      context.print(`Skipped ${skipped.length} secret value(s), because their data key is lost:`);
      for (const name of skipped) context.print(`  ${name}`);
    }
    context.print('Put each value in the secret store. Then delete the file.');
    return 0;
  }
  if (sub === 'purge') {
    const { values } = parse(rest, { force: { type: 'boolean' } }) as { values: { force?: boolean } };
    const { config, access } = await bootstrap(context);
    const names = await refuseAsStartup(() =>
      purgeSecretsApplication({ config, access, env: context.env, force: values.force === true, out: context.out ?? silent }),
    );
    context.print(names.length === 0 ? 'The table secrets holds no user credential.' : `Deleted ${names.length} secret value(s):`);
    for (const name of names) context.print(`  ${name}`);
    if (names.length > 0) {
      context.print('A backup from before the purge still holds these values. Rotate each credential that a backup can expose.');
    }
    return 0;
  }
  throw usageError(`zelkova secrets does not know the command "${sub ?? ''}".`);
}

/** A refusal of the command, such as a file that exists, has the exit code 2. The command then changed nothing. */
async function refuseAsStartup<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ZelkovaError && (error.code === 'invalid_input' || error.code === 'conflict')) {
      throw new StartupError(2, [error.message], { cause: error });
    }
    throw error;
  }
}
