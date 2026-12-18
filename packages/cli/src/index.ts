import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { StartupError, ZelkovaError, checkApplication, exitCodeOf, loadConfig, readApplicationModule, readRuntimeUpgrade } from '@zelkovajs/core';
import type { MigrationStatus, ZelkovaModuleOptions } from '@zelkovajs/core';
import { adapterMigrateConnection, adapterMigrationStatus, appContributions, migrateAdapterDatabase, readApplicationMigrations } from '@zelkovajs/core/internal';

import { USAGE } from './commands.js';
import { describeConfig } from './config.js';
import { defaultContext } from './context.js';
import type { CliContext } from './context.js';
import { DEV_DIR, compileProject, runDev } from './dev.js';
import { keysCommand } from './keys.js';
import { secretsCommand } from './secrets.js';
import { applyMigrations, bootstrap, readMigrationStatus, withIdentity } from './store.js';

export { COMMANDS, COMMAND_VARIABLES, USAGE } from './commands.js';
export type { CommandInfo, CommandOption } from './commands.js';
export { ENVIRONMENT_VARIABLES, SECRET_PLACEHOLDER, describeConfig } from './config.js';
export type { EnvironmentVariable } from './config.js';
export { defaultContext } from './context.js';
export type { CliContext } from './context.js';
export { DEV_BUILD_DIR, DEV_DIR, DEV_KEY_FILE, DEV_OWNER, compileProject, devSetup, runDev } from './dev.js';
export type { DevOptions, DevSetup } from './dev.js';
export { KEYS_RESET_USAGE, KEYS_REWRAP_USAGE } from './keys.js';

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
      case 'check':
        return await check(rest, context);
      case 'config':
        return await configCommand(rest, context);
      case 'migrate':
        return await migrateCommand(rest, context);
      case 'keys':
        return await keysCommand(rest, context);
      case 'accounts':
        return await accounts(rest, context);
      case 'secrets':
        return await secretsCommand(rest, context);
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

function parse<T extends Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>>(args: readonly string[], options: T) {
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
  await import(entryUrl(context, values.entry));
  return null;
}

/** The URL of the built entry file: `--entry`, else the `main` field of package.json, else `dist/main.js`. */
function entryUrl(context: CliContext, given: string | undefined): string {
  const entry = entryPath(context, given);
  if (!existsSync(entry)) {
    throw new StartupError(2, [`The entry file ${entry} does not exist. Build the application first, or give --entry.`]);
  }
  return pathToFileURL(entry).href;
}

function entryPath(context: CliContext, given: string | undefined): string {
  return resolve(context.cwd, given ?? mainOf(context.cwd) ?? join('dist', 'main.js'));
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

/**
 * `zelkova check`: reads the application module as `readApplication` states, and runs
 * startup steps 1 to 3. The application does not start, and the command connects to
 * no database.
 * @throws {StartupError} with the exit code 2 and every problem of the checks.
 */
async function check(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parse(args, { entry: { type: 'string' } });
  const appModule = await readApplication(context, values.entry);
  const { counts } = await checkApplication(appModule, {
    cwd: context.cwd,
    env: context.env,
    ...(context.out !== undefined ? { out: context.out } : {}),
  });
  context.print(`The check found no problem: ${counts.workflows} workflow(s), ${counts.tools} tool(s), ${counts.models} model(s).`);
  return 0;
}

/**
 * `zelkova config`: loads the configuration as startup step 1 does, and prints each
 * value and its source. It prints a placeholder for each secret value. The command
 * reads no application module, and it connects to no database.
 * @throws {StartupError} with the exit code 2 and every problem of the configuration.
 */
async function configCommand(args: readonly string[], context: CliContext): Promise<number> {
  const { positionals } = parse(args, {});
  if (positionals.length > 0) throw usageError(`zelkova config takes no arguments: ${positionals.join(' ')}.`);
  const config = await loadConfig({ cwd: context.cwd, env: context.env });
  for (const line of describeConfig(config, context.env)) context.print(line);
  return 0;
}

/**
 * `zelkova migrate`: applies the migrations, and runs the upgrade hooks. The command
 * reads the application module as `readApplication` states. The upgrade hook of the
 * runtime then cancels each unfinished run of a workflow version that the new code does
 * not have. If the project has no application, the command cancels no run. Then the
 * command applies the migrations of each PostgreSQL adapter of the application.
 */
async function migrateCommand(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parse(args, { status: { type: 'boolean' }, baseline: { type: 'string' }, entry: { type: 'string' } });
  if (values.status === true && values.baseline !== undefined) throw usageError('zelkova migrate takes --status or --baseline, not both.');
  const { config, access } = await bootstrap(context);
  const appModule = hasApplication(context, values.entry) ? await readApplication(context, values.entry) : undefined;
  const app = appModule === undefined ? { store: [], adapters: [] } : readApplicationMigrations(appModule, config);
  const appStore = appContributions(app.store);
  // The command reads the variable of each adapter before it changes a database.
  const connections = new Map(
    app.adapters.map((target) => [
      target.adapter,
      context.migrateConnection?.(target.adapter) ?? adapterMigrateConnection(target.adapter, context.env, config),
    ]),
  );
  const onLockWait = (): void => context.print('A different zelkova migrate holds the lock zelkova.migrate. This command waits for it.');

  if (values.status === true) {
    printStatus(context, await readMigrationStatus(config, access, appStore));
    for (const target of app.adapters) {
      context.print(`The database of the adapter "${target.adapter}":`);
      printStatus(context, await adapterMigrationStatus(target, connections.get(target.adapter)!));
    }
    return 0;
  }

  const baseline = values.baseline;
  if (baseline !== undefined) {
    const target = app.adapters.find((item) => item.migrations.some((m) => m.id === baseline));
    if (target === undefined && !app.store.some((m) => m.id === baseline)) {
      throw new StartupError(2, [`The application has no migration "${baseline}". The command changed nothing.`]);
    }
    const { applied } =
      target === undefined
        ? await applyMigrations(context, config, access, undefined, { contributions: appStore, baseline })
        : await migrateAdapterDatabase({ target, connection: connections.get(target.adapter)!, baseline, onLockWait });
    const where = target === undefined ? 'the system store' : `the database of the adapter "${target.adapter}"`;
    context.print(`Recorded ${applied.length} migration(s) as applied in ${where}, without a run:`);
    for (const id of applied) context.print(`  ${id}`);
    return 0;
  }

  const upgrade =
    appModule === undefined
      ? undefined
      : await readRuntimeUpgrade(appModule, { cwd: context.cwd, env: context.env, ...(context.out !== undefined ? { out: context.out } : {}) });
  const { applied } = await applyMigrations(context, config, access, upgrade, { contributions: appStore });
  context.print(applied.length === 0 ? 'The database has no pending migrations.' : `Applied ${applied.length} migration(s):`);
  for (const id of applied) context.print(`  ${id}`);
  if (upgrade === undefined) {
    context.print('The project has no application, so the command cancelled no run of an old workflow version.');
  }
  for (const target of app.adapters) {
    const result = await migrateAdapterDatabase({ target, connection: connections.get(target.adapter)!, onLockWait });
    const name = `The database of the adapter "${target.adapter}"`;
    context.print(result.applied.length === 0 ? `${name} has no pending migrations.` : `${name}: applied ${result.applied.length} migration(s):`);
    for (const id of result.applied) context.print(`  ${id}`);
  }
  return 0;
}

function printStatus(context: CliContext, status: MigrationStatus): void {
  context.print(`Applied migrations: ${status.applied.length}`);
  for (const row of status.applied) context.print(`  ${row.id}  ${row.module}  ${row.appliedAt}`);
  context.print(`Pending migrations: ${status.pending.length}`);
  for (const id of status.pending) context.print(`  ${id}`);
}

/** True if `readApplication` finds an application: `--entry`, the built entry file, or `src/main.ts`. */
function hasApplication(context: CliContext, given: string | undefined): boolean {
  return given !== undefined || existsSync(entryPath(context, given)) || existsSync(resolve(context.cwd, 'src', 'main.ts'));
}

async function accounts(args: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'reset-factors') return resetFactors(rest, context);
  if (sub !== 'create-owner') throw usageError(`zelkova accounts does not know the command "${sub ?? ''}".`);
  const { values } = parse(rest, {
    email: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', multiple: true },
    entry: { type: 'string' },
  });
  if (values.email === undefined || values.name === undefined) throw usageError('zelkova accounts create-owner needs --email and --name.');
  const roles = [...new Set(values.role ?? [])];
  if (roles.length === 0 && values.entry !== undefined) throw usageError('zelkova accounts create-owner reads --entry only with --role.');
  const { config, access } = await bootstrap(context);
  if (roles.length > 0) await checkDeclaredRoles(context, values.entry, roles);
  const { account, inviteUrl } = await withIdentity(context, config, access, (identity) =>
    identity.createOwner({ email: values.email!, displayName: values.name!, appRoles: roles }),
  );
  context.print(`Created the owner ${account.email ?? account.id}. The invitation URL is valid for 24 hours:`);
  context.print(inviteUrl);
  if (roles.length > 0) context.print(`The owner holds the roles: ${roles.join(', ')}.`);
  return 0;
}

/**
 * `zelkova accounts reset-factors`: the recovery of a person who lost each factor, also
 * of a sole owner. It issues a new invitation for an active account and prints its URL.
 * The acceptance deletes the passkeys and the TOTP factor of the account. The command
 * does not read the application module.
 * @throws {StartupError} with the exit code 2 for an unknown email or an account that is not active.
 */
async function resetFactors(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parse(args, { email: { type: 'string' } });
  if (values.email === undefined) throw usageError('zelkova accounts reset-factors needs --email.');
  const { config, access } = await bootstrap(context);
  const { account, inviteUrl } = await withIdentity(context, config, access, async (identity) => {
    try {
      return await identity.resetFactors(values.email!);
    } catch (error) {
      if (error instanceof ZelkovaError && error.code === 'not_found') {
        throw new StartupError(2, [`No active account has the email ${values.email!}. The command changed nothing.`]);
      }
      throw error;
    }
  });
  context.print(`Issued a new invitation for ${account.email ?? account.id}. The invitation URL is valid for 24 hours:`);
  context.print(inviteUrl);
  context.print('The acceptance deletes the passkeys and the TOTP factor of the account.');
  return 0;
}

/**
 * Reads the roles file of the application through the entry file. The application does
 * not start. `readApplication` states which entry file the command reads.
 * @throws {StartupError} with the exit code 2 for each role that the roles file does not declare.
 */
async function checkDeclaredRoles(context: CliContext, entry: string | undefined, roles: readonly string[]): Promise<void> {
  const appModule = await readApplication(context, entry);
  const declared = Object.keys(appModule.roles ?? {});
  const unknown = roles.filter((role) => !declared.includes(role));
  if (unknown.length > 0) {
    throw new StartupError(
      2,
      unknown.map((role) => `The roles file does not declare the role "${role}". The declared roles are: ${declared.join(', ') || 'none'}.`),
    );
  }
}

/**
 * Reads the application module. If `--entry` is given, or the built entry file exists,
 * the command imports the built entry file, as `zelkova start` does. Otherwise it
 * compiles `src` as `zelkova dev` does, into a temporary directory in `.zelkova`. It
 * imports `src/main.ts` from there, and then deletes the directory.
 * @throws {StartupError} with the exit code 2 if no built entry file and no `src/main.ts` exist.
 */
async function readApplication(context: CliContext, given: string | undefined): Promise<ZelkovaModuleOptions> {
  const source = resolve(context.cwd, 'src', 'main.ts');
  if (given !== undefined || existsSync(entryPath(context, given)) || !existsSync(source)) {
    const url = entryUrl(context, given);
    return readApplicationModule(() => import(url));
  }
  // The directory is in the project, so the compiled files resolve the packages of the project.
  await mkdir(join(context.cwd, DEV_DIR), { recursive: true, mode: 0o700 });
  const outDir = await mkdtemp(join(context.cwd, DEV_DIR, 'read-'));
  try {
    await compileProject(context.cwd, 'src', outDir);
    return await readApplicationModule(() => import(pathToFileURL(join(outDir, 'main.js')).href));
  } finally {
    // A failure of the cleanup must not hide the error of the compile or of the read.
    await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
