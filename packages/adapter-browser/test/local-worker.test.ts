import { execFileSync } from 'node:child_process';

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
    const before = new Set(processes().map((row) => row.pid));
    const worker = await startLocalWorker();
    const rows = processes();
    const pid = rows.find((row) => row.ppid === process.pid && !before.has(row.pid) && row.args.includes('worker.mjs'))!.pid;
    const runServer = rows.find((row) => row.ppid === pid && row.args.includes('run-server'))!.pid;
    try {
      process.kill(pid, 'SIGKILL');
      // Node reaps the child and sends its `exit` event before `close` starts.
      await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
      await worker.close();
    } finally {
      // The worker had no time to stop its run-server, so the test stops it.
      process.kill(runServer, 'SIGKILL');
    }
  });
});
