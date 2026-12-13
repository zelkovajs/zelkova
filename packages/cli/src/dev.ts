import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { transformFile } from '@swc/core';

import { StartupError, readApplicationModule } from '@zelkovajs/core';
import type { Configuration } from '@zelkovajs/core';
import { envMasterKeyProvider } from '@zelkovajs/core/internal';

import { WORKER_SECRET_VARIABLE, startDevWorker } from './browser-worker.js';
import type { CliContext } from './context.js';
import { applyMigrations, bootstrap, withIdentity } from './store.js';

/** The directory of the local state of `zelkova dev`. `.gitignore` lists it. */
export const DEV_DIR = '.zelkova';
/** The development master key, in Base64. */
export const DEV_KEY_FILE = join(DEV_DIR, 'dev.key');
/** The directory of the compiled files. */
export const DEV_BUILD_DIR = join(DEV_DIR, 'dev');

/** The owner that `zelkova dev` invites when the database has no active owner. */
export const DEV_OWNER = { email: 'owner@example.com', displayName: 'Owner' } as const;

export interface DevOptions {
  /** The source directory. The default is `src`. */
  src?: string;
  /** The entry file in the source directory. The default is `src/main.ts`. */
  entry?: string;
  /** The owner to invite. The default is `DEV_OWNER`. */
  owner?: { email: string; displayName: string };
  /** Ends the command, as SIGINT does. A test gives it. */
  signal?: AbortSignal;
}

export interface DevSetup {
  /** True if this run created `.zelkova/dev.key`. */
  keyCreated: boolean;
  /** The environment of the application process: the context's environment with the development key. */
  env: Record<string, string | undefined>;
  /** The IDs of the migrations that this run applied. */
  applied: string[];
  /** The owner invitation URL, or `null` if the database has an active owner. */
  inviteUrl: string | null;
  config: Configuration;
}

/**
 * The setup of `zelkova dev`, before the first compile. It refuses `NODE_ENV=production`,
 * creates the development master key, applies the pending migrations, and invites an
 * owner if the database has no active owner. It uses the PostgreSQL that
 * `ZELKOVA_DATABASE_URL` names, and it starts no database.
 * @throws {StartupError} with the exit code 2 for `NODE_ENV=production` or an invalid configuration.
 */
export async function devSetup(context: CliContext, options: DevOptions = {}): Promise<DevSetup> {
  if (context.env['NODE_ENV'] === 'production') {
    throw new StartupError(1, ['zelkova dev does not run when NODE_ENV is "production". Use zelkova start.']);
  }
  const { key, created } = await devKey(context.cwd);
  // `ZELKOVA_DEV` tells the application to allow each new model. See `devMode` of the core package.
  // `zelkova dev` keeps the `env` secret store as its default. An instance uses `database` when the variable is not set.
  const env = {
    ...context.env,
    ZELKOVA_SECRET_STORE: context.env['ZELKOVA_SECRET_STORE'] || 'env',
    ZELKOVA_DEV: '1',
    ZELKOVA_MASTER_KEY_PROVIDER: 'env',
    ZELKOVA_MASTER_KEY: key.toString('base64'),
  };
  const devContext: CliContext = {
    ...context,
    env,
    masterKeyProvider: context.masterKeyProvider ?? envMasterKeyProvider(key),
  };
  const { config, access } = await bootstrap(devContext);
  const { applied } = await applyMigrations(devContext, config, access);
  const owner = options.owner ?? DEV_OWNER;
  const inviteUrl = await withIdentity(devContext, config, access, async (identity) => {
    if (await identity.hasActiveOwner()) return null;
    return (await identity.createOwner(owner)).inviteUrl;
  });
  return { keyCreated: created, env, applied, inviteUrl, config };
}

/** Reads `.zelkova/dev.key`, or creates it with a new random key of 32 bytes. */
async function devKey(cwd: string): Promise<{ key: Buffer; created: boolean }> {
  const file = join(cwd, DEV_KEY_FILE);
  if (existsSync(file)) {
    const key = Buffer.from((await readFile(file, 'utf8')).trim(), 'base64');
    if (key.length !== 32) {
      throw new StartupError(1, [`The file ${file} does not hold a key of 32 bytes in Base64. Delete it to make a new key.`]);
    }
    return { key, created: false };
  }
  const key = randomBytes(32);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${key.toString('base64')}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return { key, created: true };
}

/**
 * Compiles each TypeScript file of `src` with SWC into `outDir`. SWC keeps the
 * decorator metadata that dependency injection reads. Runners built on esbuild drop it.
 * Returns the paths of the compiled files, relative to `outDir`.
 */
export async function compileProject(cwd: string, src = 'src', outDir = DEV_BUILD_DIR): Promise<string[]> {
  const srcDir = resolve(cwd, src);
  const target = resolve(cwd, outDir);
  await rm(target, { recursive: true, force: true });
  const written: string[] = [];
  for (const file of await typescriptFiles(srcDir)) {
    const output = await transformFile(file, {
      swcrc: false,
      configFile: false,
      sourceMaps: 'inline',
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2023',
        keepClassNames: true,
      },
      module: { type: 'es6' },
    });
    const path = relative(srcDir, file).replace(/\.(m?)ts$/, '.$1js');
    await mkdir(dirname(join(target, path)), { recursive: true });
    await writeFile(join(target, path), output.code);
    written.push(path);
  }
  return written.sort();
}

async function typescriptFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await typescriptFiles(path)));
    else if (/\.m?ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

/**
 * `zelkova dev`: the setup, then a loop. The loop compiles the source, runs the entry
 * in a child process, and restarts the child after each change to the source or to
 * the configuration file. The returned promise ends when the process gets SIGINT or SIGTERM.
 */
export async function runDev(context: CliContext, options: DevOptions = {}): Promise<number> {
  const setup = await devSetup(context, options);
  if (setup.keyCreated) context.print(`Created the development master key in ${DEV_KEY_FILE}.`);
  if (setup.applied.length > 0) context.print(`Applied ${setup.applied.length} migration(s).`);
  if (setup.inviteUrl !== null) {
    context.print(`The database has no active owner. Open this URL to set the owner's password: ${setup.inviteUrl}`);
  }
  const src = options.src ?? 'src';
  const entry = options.entry ?? join(src, 'main.ts');
  const compiledEntry = resolve(context.cwd, DEV_BUILD_DIR, relative(resolve(context.cwd, src), resolve(context.cwd, entry))).replace(
    /\.(m?)ts$/,
    '.$1js',
  );

  // The read imports the entry in this process, as `zelkova check` does. The application does not start.
  const worker = await startDevWorker(context, setup.config, async () => {
    await compileProject(context.cwd, src);
    return readApplicationModule(() => import(pathToFileURL(compiledEntry).href));
  });
  if (worker !== null) {
    setup.env['ZELKOVA__BROWSER__WORKER_URL'] = worker.url;
    setup.env[WORKER_SECRET_VARIABLE] = worker.secret;
    context.print(`Started a local browser worker at ${worker.url}.`);
  }

  let child: ChildProcess | null = null;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<void> = Promise.resolve();

  const stopChild = async (): Promise<void> => {
    const current = child;
    child = null;
    if (current === null || current.exitCode !== null || current.signalCode !== null) return;
    await new Promise<void>((done) => {
      current.once('exit', () => done());
      // The child leads its own process group. A negative PID signals the whole group,
      // so a subprocess of the application stops as well.
      try {
        process.kill(-current.pid!, 'SIGTERM');
      } catch {
        current.kill('SIGTERM');
      }
    });
  };
  const restart = (): void => {
    queue = queue.then(async () => {
      await stopChild();
      try {
        await compileProject(context.cwd, src);
      } catch (error) {
        context.printError(`The compile failed: ${(error as Error).message}`);
        return;
      }
      // The child has its own process group. So a Ctrl-C at the terminal reaches only
      // this process, and the child gets one SIGTERM from stopChild, not two signals.
      const started = spawn(process.execPath, ['--enable-source-maps', compiledEntry], {
        cwd: context.cwd,
        env: setup.env,
        stdio: 'inherit',
        detached: true,
      });
      child = started;
      started.once('exit', (code, signal) => {
        if (child !== started) return;
        if (signal === null && code !== 0) context.printError(`The application exited with the code ${code}. zelkova dev waits for a change.`);
      });
    });
  };

  const watchers: FSWatcher[] = [];
  const onChange = (): void => {
    clearTimeout(timer);
    timer = setTimeout(restart, 100);
  };
  try {
    watchers.push(watch(resolve(context.cwd, src), { recursive: true }, onChange));
    // The directory watch also sees a configuration file that appears after startup.
    const configFile = resolve(context.cwd, context.env['ZELKOVA_CONFIG'] || 'zelkova.config.ts');
    if (existsSync(dirname(configFile))) {
      watchers.push(
        watch(dirname(configFile), (_event, name) => {
          if (name !== null && resolve(dirname(configFile), name) === configFile) onChange();
        }),
      );
    }
  } catch (error) {
    // For example, a source directory that does not exist. The worker container must not stay.
    for (const watcher of watchers) watcher.close();
    await worker?.stop();
    throw error;
  }
  restart();

  return new Promise<number>((done) => {
    const finish = (): void => {
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      for (const watcher of watchers) watcher.close();
      clearTimeout(timer);
      void queue
        .then(stopChild)
        .then(() => worker?.stop())
        .then(() => done(0));
    };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    options.signal?.addEventListener('abort', finish, { once: true });
  });
}
