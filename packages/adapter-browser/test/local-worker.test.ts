import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { startLocalWorker } from './support/worker.js';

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
});
