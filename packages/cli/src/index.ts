import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { StartupError, exitCodeOf } from '@zelkovajs/core';

import { defaultContext } from './context.js';
import type { CliContext } from './context.js';
import { runDev } from './dev.js';
import { applyMigrations, bootstrap, readMigrationStatus, withIdentity } from './store.js';

export { defaultContext } from './context.js';
export type { CliContext } from './context.js';
export { DEV_BUILD_DIR, DEV_DIR, DEV_KEY_FILE, DEV_OWNER, compileProject, devSetup, runDev } from './dev.js';
export type { DevOptions, DevSetup } from './dev.js';

export const USAGE = `Usage: zelkova <command>

Commands:
  start [--entry <file>]                         Run the built application
  dev [--src <dir>] [--entry <file>]             Run from source, and restart on changes
  migrate [--status]                             Apply the migrations, or list them
  accounts create-owner --email <e> --name <n>   Create the first owner, or a recovery owner`;

/**
 * Runs one `zelkova` command. Returns the exit code: 0 for success, 1 for a failure
 * while the command runs, 2 for an invalid configuration or application. `start`
 * returns `null` while the application runs, and the process then stays alive.
 */
export async function main(argv: readonly string[], context: CliContext = defaultContext()): Promise<number | null> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'start':
        return await start(rest, context);
      case 'dev':
        return await dev(rest, context);
      case 'migrate':
        return await migrateCommand(rest, context);
      case 'accounts':
        return await accounts(rest, context);
      case undefined:
      case 'help':
      case '--help':
        context.print(USAGE);
        return command === undefined ? 2 : 0;
      default:
        context.printError(`zelkova does not know the command "${command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    context.printError(error instanceof Error ? error.message : String(error));
    return exitCodeOf(error);
  }
}

/** A command line that is not valid. The exit code is 2. */
function usageError(message: string): StartupError {
  return new StartupError(1, [`${message}\n\n${USAGE}`]);
}

function parse<T extends Record<string, { type: 'string' | 'boolean' }>>(args: readonly string[], options: T) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw usageError((error as Error).message);
  }
}

/**
 * `zelkova start`: imports the built entry file, which calls `Zelkova.create` and
 * `start`. The entry is `--entry`, else the `main` field of package.json, else `dist/main.js`.
 */
async function start(args: readonly string[], context: CliContext): Promise<number | null> {
  const { values } = parse(args, { entry: { type: 'string' } });
  const entry = resolve(context.cwd, values.entry ?? mainOf(context.cwd) ?? join('dist', 'main.js'));
  if (!existsSync(entry)) {
    throw new StartupError(2, [`The entry file ${entry} does not exist. Build the application first, or give --entry.`]);
  }
  await import(pathToFileURL(entry).href);
  return null;
}

function mainOf(cwd: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { main?: unknown };
    return typeof pkg.main === 'string' ? pkg.main : undefined;
  } catch {
    return undefined;
  }
}

async function dev(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parse(args, { src: { type: 'string' }, entry: { type: 'string' } });
  return runDev(context, {
    ...(values.src !== undefined ? { src: values.src } : {}),
    ...(values.entry !== undefined ? { entry: values.entry } : {}),
  });
}

async function migrateCommand(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parse(args, { status: { type: 'boolean' } });
  const { config, access } = await bootstrap(context);
  if (values.status === true) {
    const status = await readMigrationStatus(config, access);
    context.print(`Applied migrations: ${status.applied.length}`);
    for (const row of status.applied) context.print(`  ${row.id}  ${row.module}  ${row.appliedAt}`);
    context.print(`Pending migrations: ${status.pending.length}`);
    for (const id of status.pending) context.print(`  ${id}`);
    return 0;
  }
  const { applied } = await applyMigrations(context, config, access);
  context.print(applied.length === 0 ? 'The database has no pending migrations.' : `Applied ${applied.length} migration(s):`);
  for (const id of applied) context.print(`  ${id}`);
  return 0;
}

async function accounts(args: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== 'create-owner') throw usageError(`zelkova accounts does not know the command "${sub ?? ''}".`);
  const { values } = parse(rest, { email: { type: 'string' }, name: { type: 'string' } });
  if (values.email === undefined || values.name === undefined) throw usageError('zelkova accounts create-owner needs --email and --name.');
  const { config, access } = await bootstrap(context);
  const { account, inviteUrl } = await withIdentity(context, config, access, (identity) =>
    identity.createOwner({ email: values.email!, displayName: values.name! }),
  );
  context.print(`Created the owner ${account.email ?? account.id}. The invitation URL is valid for 24 hours:`);
  context.print(inviteUrl);
  return 0;
}
