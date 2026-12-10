import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { freePort, startLocalWorker } from './support/worker.js';

/** The ID and the command line of each process. */
function processes(): { pid: number; ppid: number; args: string }[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)!)
    .map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args: args! }));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the local worker', () => {
  it('closes after a signal from outside ended the worker process', async () => {
    const worker = await startLocalWorker();
    const rows = processes();
    const pid = rows.find((row) => row.ppid === process.pid && row.args.includes('worker.mjs'))!.pid;
    const runServer = rows.find((row) => row.ppid === pid && row.args.includes('run-server'))!.pid;
    process.kill(pid, 'SIGKILL');
    // Node reaps the child and sends its `exit` event before `close` starts.
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
    // The worker had no time to stop its run-server. run-server ends when its stdin closes.
    await expect.poll(() => alive(runServer), { timeout: 10_000 }).toBe(false);
    await worker.close();
  });

  it('stops when its parent process ends without close', async () => {
    const source = fileURLToPath(new URL('../src/local-worker.ts', import.meta.url));
    const script = `import { startLocalWorker } from ${JSON.stringify(source)}; await startLocalWorker(); console.log('ready'); setInterval(() => {}, 60_000);`;
    // The worker keeps its temporary directory, because close does not run. The test removes it.
    const tmp = await mkdtemp(join(tmpdir(), 'zelkova-parent-'));
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, TMPDIR: tmp } });
    const pids: number[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        parent.stdout!.on('data', (chunk: Buffer) => chunk.toString().includes('ready') && resolve());
        parent.once('exit', () => reject(new Error('The parent process ended before the worker was ready.')));
      });
      const rows = processes();
      const pid = rows.find((row) => row.ppid === parent.pid && row.args.includes('worker.mjs'))!.pid;
      const runServer = rows.find((row) => row.ppid === pid && row.args.includes('run-server'))!.pid;
      pids.push(pid, runServer);
      const ended = new Promise((done) => parent.once('exit', done));
      parent.kill('SIGKILL');
      await ended;
      await expect.poll(() => [alive(pid), alive(runServer)], { timeout: 10_000 }).toEqual([false, false]);
    } finally {
      // After a failure, the test stops each process that remains.
      for (const pid of [parent.pid!, ...pids]) if (alive(pid)) process.kill(pid, 'SIGKILL');
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('stops run-server when a signal ends the worker before run-server listens', async () => {
    // This preload makes the listen of run-server wait for one minute. The worker then
    // ends before run-server listens.
    const hold = `if (process.argv.includes('run-server')) {
      const { Server } = process.getBuiltinModule('node:net');
      const listen = Server.prototype.listen;
      Server.prototype.listen = function (...args) { setTimeout(() => listen.apply(this, args), 60_000); return this; };
    }`;
    const worker = spawn(process.execPath, [fileURLToPath(new URL('../worker/worker.mjs', import.meta.url))], {
      stdio: 'ignore',
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(hold)}`,
        ZELKOVA_BROWSER_WORKER_SECRET: randomBytes(32).toString('hex'),
        ZELKOVA_WORKER_HOST: '127.0.0.1',
        ZELKOVA_WORKER_PORT: String(await freePort()),
        ZELKOVA_WORKER_PROXY_PORT: String(await freePort()),
        ZELKOVA_WORKER_SERVER_PORT: String(await freePort()),
      },
    });
    let runServer: number | undefined;
    try {
      await expect
        .poll(() => (runServer = processes().find((row) => row.ppid === worker.pid && row.args.includes('run-server'))?.pid), { timeout: 10_000 })
        .toBeDefined();
      const ended = new Promise((done) => worker.once('exit', done));
      worker.kill('SIGKILL');
      await ended;
      await expect.poll(() => alive(runServer!), { timeout: 10_000 }).toBe(false);
    } finally {
      // After a failure, the test stops each process that remains.
      for (const pid of [worker.pid!, runServer]) if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});
