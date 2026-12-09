// Trial 0008: the shared parts of the scripts. The report lines, the worker
// containers and the memory of a container.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { chromium } from 'playwright-core';

const run = promisify(execFile);

/** The tag of the official Playwright image. It has the same version as `playwright-core`. */
export const PLAYWRIGHT_VERSION = '1.65.1';
export const PLAYWRIGHT_IMAGE = `mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble`;
/** The name prefix of each container of the trial. `cleanup` removes each one. */
export const PREFIX = 'trial-0008';

let failures = 0;
export function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
  return ok;
}
export function info(name, detail) {
  console.log(`INFO ${name} ${JSON.stringify(detail)}`);
}
export function failed() {
  return failures;
}
export function result() {
  console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
  return failures === 0 ? 0 : 1;
}
export async function failureOf(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}
/** The first line of an error message, without the call log of Playwright. */
export function firstLine(error) {
  return String(error?.message ?? error).split('\n')[0];
}

export async function docker(...args) {
  const { stdout } = await run('docker', args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/** A free TCP port on 127.0.0.1. */
export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** A secret path for `run-server --path`: 32 random bytes as hex. */
export function secretPath() {
  return `/${randomBytes(32).toString('hex')}`;
}

/**
 * Starts `run-server` in a container of the Playwright image. With `network: 'host'`,
 * the server binds 127.0.0.1 of the host, and the browser reaches the test site on
 * `*.localhost`. With a different network, the container publishes no port.
 *
 * `command` chooses how the container gets the server: `npx` downloads
 * `playwright-core` at each start, as the Playwright documentation shows. `mount` runs
 * the `playwright-core` of this trial from a read-only mount, as an image with the
 * package installed does.
 *
 * With `gate`, `run-server` binds 127.0.0.1 of the container on `gate.innerPort` with
 * the path `/`. The gate of check 3 then listens on `port` and checks the secret.
 */
export async function startWorker({
  name,
  network = 'host',
  port,
  path,
  serverVersion = PLAYWRIGHT_VERSION,
  image = PLAYWRIGHT_IMAGE,
  command = 'mount',
  memory = '2g',
  extraArgs = [],
  proxy,
  gate,
}) {
  const host = network === 'host' ? '127.0.0.1' : '0.0.0.0';
  const serverArgs =
    gate === undefined
      ? ['run-server', '--host', host, '--port', String(port), '--path', path, ...extraArgs]
      : ['run-server', '--host', '127.0.0.1', '--port', String(gate.innerPort), ...extraArgs];
  let shell =
    command === 'npx'
      ? `npx -y playwright-core@${serverVersion} ${serverArgs.join(' ')}`
      : `exec node /opt/pw/cli.js ${serverArgs.join(' ')}`;
  const mount = command === 'mount' ? ['-v', `${fileURLToPath(new URL('./node_modules/playwright-core', import.meta.url))}:/opt/pw:ro`] : [];
  // The filter proxy of check 5 runs beside run-server, on 127.0.0.1 of the worker.
  const env = [];
  if (proxy !== undefined) {
    mount.push('-v', `${fileURLToPath(new URL('./filter-proxy.mjs', import.meta.url))}:/opt/filter-proxy.mjs:ro`);
    env.push('-e', `FILTER_PROXY_SECRET=${proxy.secret}`);
    shell = `node /opt/filter-proxy.mjs ${proxy.port} & ${shell}`;
  }
  if (gate !== undefined) {
    mount.push('-v', `${fileURLToPath(new URL('./gate.mjs', import.meta.url))}:/opt/gate.mjs:ro`);
    env.push('-e', `WORKER_SECRET=${gate.secret}`);
    shell = `node /opt/gate.mjs ${host} ${port} ${gate.innerPort} & ${shell}`;
  }
  const id = await docker(
    'run', '-d', '--rm', '--init', '--shm-size=1g',
    '--name', `${PREFIX}-${name}`,
    '--network', network,
    '--memory', memory,
    '--user', 'pwuser', '--workdir', '/home/pwuser',
    ...mount,
    ...env,
    image, '/bin/sh', '-c', shell,
  );
  return { id, name: `${PREFIX}-${name}`, port, path, host };
}

/** Tries `chromium.connect` until it works, or until the time limit. Returns the browser and the time in ms. */
export async function connectWhenReady(wsEndpoint, { limitMs = 120_000, options = {} } = {}) {
  const started = performance.now();
  let lastError;
  while (performance.now() - started < limitMs) {
    try {
      const browser = await chromium.connect(wsEndpoint, { timeout: 5_000, ...options });
      return { browser, ms: Math.round(performance.now() - started) };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastError;
}

/** The memory of a container, in MiB, from `docker stats`. */
export async function memoryMiB(container) {
  const text = await docker('stats', '--no-stream', '--format', '{{.MemUsage}}', container);
  const used = text.split('/')[0].trim();
  const value = Number.parseFloat(used);
  if (used.endsWith('GiB')) return Math.round(value * 1024);
  if (used.endsWith('MiB')) return Math.round(value);
  if (used.endsWith('KiB')) return Math.round(value / 1024);
  return Math.round(value / 1024 / 1024);
}

/** Removes each container of the trial. It runs at the end, also after a failure. */
export async function cleanup() {
  const ids = await docker('ps', '-aq', '--filter', `name=${PREFIX}-`);
  if (ids !== '') await docker('rm', '-f', ...ids.split('\n')).catch(() => {});
  const networks = await docker('network', 'ls', '-q', '--filter', `name=${PREFIX}-`);
  if (networks !== '') await docker('network', 'rm', ...networks.split('\n')).catch(() => {});
}
