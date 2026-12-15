import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BrowserWorker } from '@zelkovajs/adapter-kit/contracts';

// A local browser worker for the tests: `worker/worker.mjs` with the Chromium of
// playwright-core, on free ports of 127.0.0.1. Its temporary directory is its own, so a
// test can see each file that the worker keeps. `startTestWorker` of the testing entry
// point uses it. The package does not export this file.

const WORKER = fileURLToPath(new URL('../worker/worker.mjs', import.meta.url));

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

export interface LocalWorker {
  /** The worker settings for `bind`. */
  readonly settings: BrowserWorker;
  /** The output of the worker process. */
  output(): string;
  /** Each file in the download directories of the worker. */
  downloads(): Promise<string[]>;
  /** The size in bytes of all the files in the download directories of the worker. */
  downloadBytes(): Promise<number>;
  /** Stops the worker process, and waits for its end. */
  stop(): Promise<void>;
  /** Starts the worker process again on the same ports. */
  start(): Promise<void>;
  /** Stops the worker and removes its temporary directory. */
  close(): Promise<void>;
}

/** The number of times that `startLocalWorker` tries new free ports. */
const PORT_ATTEMPTS = 3;

export async function startLocalWorker(): Promise<LocalWorker> {
  const secret = randomBytes(32).toString('hex');
  let [port, proxyPort, serverPort] = [0, 0, 0];
  const tmp = await mkdtemp(join(tmpdir(), 'zelkova-worker-'));
  let child: ChildProcess | null = null;
  let output = '';

  const start = async (): Promise<void> => {
    const process_ = spawn(process.execPath, [WORKER], {
      // The IPC channel closes when this process ends, and the worker then stops.
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        TMPDIR: tmp,
        ZELKOVA_BROWSER_WORKER_SECRET: secret,
        ZELKOVA_WORKER_HOST: '127.0.0.1',
        ZELKOVA_WORKER_PORT: String(port),
        ZELKOVA_WORKER_PROXY_PORT: String(proxyPort),
        ZELKOVA_WORKER_SERVER_PORT: String(serverPort),
      },
    });
    child = process_;
    // `output` keeps the output of an earlier process. Only a ready line of this process counts.
    const from = output.length;
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer): void => {
        output += chunk.toString();
        if (output.includes('The browser worker is ready', from)) resolve();
      };
      process_.stdout!.on('data', onData);
      process_.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
      // `close` comes after the last output, so the error holds the full output.
      process_.once('close', () => reject(new Error(`The worker ended:\n${output}`)));
    });
  };

  const stop = async (): Promise<void> => {
    const process_ = child;
    child = null;
    // A child that a signal ended has a `signalCode` and no `exitCode`.
    if (process_ === null || process_.exitCode !== null || process_.signalCode !== null) return;
    const ended = new Promise((done) => process_.once('exit', done));
    process_.kill('SIGTERM');
    await ended;
  };

  /** The path of each file in the download directories of the worker. */
  const files = async (): Promise<string[]> => {
    const found: string[] = [];
    for (const entry of await readdir(tmp)) {
      if (!entry.startsWith('playwright-artifacts-')) continue;
      for (const file of await readdir(join(tmp, entry), { recursive: true, withFileTypes: true })) if (file.isFile()) found.push(join(file.parentPath, file.name));
    }
    return found;
  };

  // A different process can take a free port before the worker listens on it. Then the
  // worker starts again on new free ports.
  for (let attempt = 1; ; attempt++) {
    [port, proxyPort, serverPort] = [await freePort(), await freePort(), await freePort()];
    output = '';
    try {
      await start();
      break;
    } catch (error) {
      if (attempt < PORT_ATTEMPTS && output.includes('EADDRINUSE')) continue;
      await rm(tmp, { recursive: true, force: true });
      throw error;
    }
  }
  return {
    settings: { url: `ws://127.0.0.1:${port}/`, secret, proxy: `http://127.0.0.1:${proxyPort}` },
    output: () => output,
    downloads: async () => (await files()).map((path) => basename(path)),
    async downloadBytes() {
      // Chromium can delete a file between the list and the stat.
      const sizes = await Promise.all((await files()).map((path) => stat(path).then((info) => info.size, () => 0)));
      return sizes.reduce((sum, size) => sum + size, 0);
    },
    stop,
    start,
    async close() {
      await stop();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}
