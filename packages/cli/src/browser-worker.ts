import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { StartupError } from '@zelkovajs/core';
import type { Configuration, ZelkovaModuleOptions } from '@zelkovajs/core';
import { browserAdapterProblems } from '@zelkovajs/core/internal';

import type { CliContext } from './context.js';

/** The package that holds the browser adapter and the container definition of the worker. */
const ADAPTER_PACKAGE = '@zelkovajs/adapter-browser';
/** The variable of the worker secret, for the worker and for the application. */
export const WORKER_SECRET_VARIABLE = 'ZELKOVA_BROWSER_WORKER_SECRET';
/** The file of the secret of the local worker, in `.zelkova/`. */
export const DEV_WORKER_SECRET_FILE = join('.zelkova', 'browser-worker.secret');
/** The tag of the image that `zelkova dev` builds. */
export const DEV_WORKER_IMAGE = 'zelkova-browser-worker:dev';
/** The longest time from `docker run` to the ready line of the worker. */
const READY_TIMEOUT_MS = 120_000;

const NO_DOCKER = 'zelkova dev needs Docker to start a local browser worker. Install Docker, or set browser.workerUrl to a running browser worker.';

/** A local browser worker of `zelkova dev`. */
export interface DevWorker {
  /** The value of `browser.workerUrl` for the application. */
  url: string;
  secret: string;
  /** Stops the worker. The container then goes away. */
  stop(): Promise<void>;
}

/**
 * Starts a local browser worker in Docker, if the project depends on
 * `@zelkovajs/adapter-browser`, the configuration has no `browser.workerUrl`, and the
 * application module has a browser adapter. `readModule` reads the module, and the
 * function calls it only after the first two checks pass. It builds the image from the
 * `worker/` directory of the installed package. It writes a new secret to
 * `.zelkova/browser-worker.secret`, and publishes the worker port on 127.0.0.1 only.
 * @returns the worker, or `null` if the project needs no local worker.
 * @throws {StartupError} if Docker is missing, or if the worker does not start.
 */
export async function startDevWorker(
  context: CliContext,
  config: Configuration,
  readModule: () => Promise<ZelkovaModuleOptions>,
): Promise<DevWorker | null> {
  if (config.values.browser.workerUrl !== undefined || !dependsOnAdapter(context.cwd)) return null;
  if (!(await hasBrowserAdapter(context, config, readModule))) return null;
  let workerDir: string;
  try {
    workerDir = join(dirname(createRequire(join(context.cwd, 'package.json')).resolve(`${ADAPTER_PACKAGE}/package.json`)), 'worker');
  } catch {
    throw new StartupError(1, [`The project lists ${ADAPTER_PACKAGE}, but the package is not installed. Install the dependencies of the project.`]);
  }

  const secret = randomBytes(32).toString('hex');
  const secretFile = join(context.cwd, DEV_WORKER_SECRET_FILE);
  await mkdir(dirname(secretFile), { recursive: true, mode: 0o700 });
  await writeFile(secretFile, `${secret}\n`, { mode: 0o600 });
  await chmod(secretFile, 0o600);
  const env = { ...context.env, [WORKER_SECRET_VARIABLE]: secret };

  context.print('Building the image of the browser worker. The first build downloads Node.js and Chromium, about 600 MB.');
  const build = await docker(['build', '-q', '-t', DEV_WORKER_IMAGE, workerDir], env);
  if (build.code !== 0) {
    throw new StartupError(1, [`The build of the browser worker image failed. Check that Docker runs.\n${build.stderr.trim()}`]);
  }

  // One name for each project, so a container that an earlier run left goes away first.
  const name = `zelkova-dev-worker-${createHash('sha256').update(resolve(context.cwd)).digest('hex').slice(0, 8)}`;
  const { port, child } = await runWorker(name, workerDir, env);
  let stopping = false;
  child.once('exit', () => {
    if (!stopping) context.printError('The local browser worker ended. Restart zelkova dev to start it again.');
  });
  createInterface({ input: child.stdout! }).on('line', (line) => context.print(`browser worker: ${line}`));
  createInterface({ input: child.stderr! }).on('line', (line) => context.printError(`browser worker: ${line}`));

  return {
    url: `ws://127.0.0.1:${port}/`,
    secret,
    async stop() {
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const ended = new Promise((done) => child.once('exit', done));
      // `docker run` sends the signal on to the worker. The container then stops and goes away.
      child.kill('SIGTERM');
      const timer = setTimeout(() => void docker(['rm', '-f', name], env), 15_000);
      await ended;
      clearTimeout(timer);
    },
  };
}

/** The number of times that `startDevWorker` tries a free port. */
const PORT_ATTEMPTS = 3;

/**
 * Runs the worker container on a free port of 127.0.0.1, and waits for its ready line.
 * A different process can take the free port before Docker publishes it. Then the
 * function runs the container again on a new free port.
 */
async function runWorker(name: string, workerDir: string, env: CliContext['env']): Promise<{ port: number; child: ChildProcess }> {
  for (let attempt = 1; ; attempt++) {
    await docker(['rm', '-f', name], env);
    const port = await freePort();
    // The secret goes to Docker in the environment, not in the arguments. The seccomp
    // profile of the package lets Chromium use its sandbox (#765). Docker passes on
    // ZELKOVA_WORKER_ALLOW_NO_SANDBOX only if the environment of the command has it (#820).
    const seccomp = `seccomp=${join(workerDir, 'seccomp.json')}`;
    const child = spawn(
      'docker',
      ['run', '--rm', '--name', name, '--shm-size', '1g', '--security-opt', seccomp, '-e', WORKER_SECRET_VARIABLE, '-e', 'ZELKOVA_WORKER_ALLOW_NO_SANDBOX', '-p', `127.0.0.1:${port}:3000`, DEV_WORKER_IMAGE],
      // Its own process group, as the application has: a Ctrl-C at the terminal reaches
      // only zelkova dev, and stop() then ends the worker.
      { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
    );
    try {
      await whenReady(child);
      return { port, child };
    } catch (error) {
      // Docker states a port in use in one of these two forms.
      if (attempt >= PORT_ATTEMPTS || !/port is already allocated|address already in use/.test((error as Error).message)) throw error;
    }
  }
}

/** True if `package.json` of the project lists the browser adapter package. */
function dependsOnAdapter(cwd: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    return pkg['dependencies']?.[ADAPTER_PACKAGE] !== undefined || pkg['devDependencies']?.[ADAPTER_PACKAGE] !== undefined;
  } catch {
    return false;
  }
}

/**
 * True if the application module has a browser adapter. The rule is the check of
 * startup step 2, for a configuration with no `browser.workerUrl`. If the read fails,
 * the function prints the error and returns false. The application then gets the
 * same error at its start.
 */
async function hasBrowserAdapter(
  context: CliContext,
  config: Configuration,
  readModule: () => Promise<ZelkovaModuleOptions>,
): Promise<boolean> {
  let options: ZelkovaModuleOptions;
  try {
    options = await readModule();
  } catch (error) {
    context.printError(
      `zelkova dev could not read the application module, so it started no local browser worker. If the module has a browser adapter, restart zelkova dev after the fix. ${(error as Error).message}`,
    );
    return false;
  }
  return browserAdapterProblems(options.adapters ?? {}, config).length > 0;
}

/** Runs one `docker` command to its end. */
function docker(args: string[], env: CliContext['env']): Promise<{ code: number; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn('docker', args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.once('error', (error: NodeJS.ErrnoException) =>
      fail(error.code === 'ENOENT' ? new StartupError(1, [NO_DOCKER], { cause: error }) : error),
    );
    child.once('close', (code) => done({ code: code ?? 1, stderr }));
  });
}

/** Waits for the ready line of the worker. Fails if the process ends first, or after the time limit. */
function whenReady(child: ChildProcess): Promise<void> {
  return new Promise((done, fail) => {
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new StartupError(1, ['The local browser worker did not start in 2 minutes.']));
    }, READY_TIMEOUT_MS);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      if (output.includes('The browser worker is ready')) finish();
    };
    const onExit = (): void => finish(new StartupError(1, [`The local browser worker did not start.\n${output.trim()}`]));
    const onError = (error: NodeJS.ErrnoException): void =>
      finish(error.code === 'ENOENT' ? new StartupError(1, [NO_DOCKER], { cause: error }) : error);
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      child.stdout!.off('data', onData);
      child.stderr!.off('data', onData);
      child.off('close', onExit);
      child.off('error', onError);
      if (error === undefined) done();
      else fail(error);
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    // `close` comes after the last output, so the error holds the full output.
    child.once('close', onExit);
    child.once('error', onError);
  });
}

/** A free TCP port on 127.0.0.1. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}
