// Trial 0001: can DBOS Transact run on PGlite through the PGlite socket server?
//
// This process owns PGlite (in memory) and its socket server. It starts each
// DBOS process (worker.mjs) as a child process, so that it can kill one with
// SIGKILL and keep the database alive.
//
// Run: node trial.mjs
// Environment (optional): MAX_CONNECTIONS (socket server), POOL_SIZE (DBOS pool).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const maxConnections = Number(process.env.MAX_CONNECTIONS ?? '100');
const poolSize = process.env.POOL_SIZE ?? '10';
const counterDir = mkdtempSync(join(tmpdir(), 'trial-0001-'));

const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections });
await server.start();
const databaseUrl = `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`;
const version = (await db.query('select version()')).rows[0].version;
console.log(`[trial] node ${process.version}; ${version}`);
console.log(`[trial] socket server at ${server.getServerConn()}, maxConnections ${maxConnections}, DBOS pool ${poolSize}`);

function readCount(workflowID, name) {
  const file = join(counterDir, `${workflowID}.${name}`);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
}

function counts(workflowID) {
  return {
    step1: readCount(workflowID, 'step1'),
    step2Start: readCount(workflowID, 'step2-start'),
    step2End: readCount(workflowID, 'step2-end'),
  };
}

function startWorker(mode, workflowID, executorID) {
  const child = spawn(process.execPath, ['worker.mjs', mode, workflowID], {
    cwd: import.meta.dirname,
    env: { ...process.env, DATABASE_URL: databaseUrl, COUNTER_DIR: counterDir, EXECUTOR_ID: executorID, POOL_SIZE: poolSize },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  children.add(child);
  const exited = new Promise((resolve) =>
    child.on('exit', (code, signal) => {
      children.delete(child);
      resolve({ code, signal });
    }),
  );
  return { child, exited };
}

async function withTimeout(promise, ms, what) {
  const timeout = sleep(ms).then(() => {
    throw new Error(`timeout after ${ms} ms: ${what}`);
  });
  return Promise.race([promise, timeout]);
}

const children = new Set();
const failures = [];
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`[trial] ${ok ? 'PASS' : 'FAIL'} ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
  if (!ok) failures.push(label);
}

// Print the state of the shared connection, to show a stall.
const statsTimer = setInterval(() => {
  if (process.env.TRIAL_STATS === 'true') {
    console.log(`[trial] stats ${JSON.stringify(server.getStats())}, in transaction: ${db.isInTransaction()}`);
  }
}, 2000);

try {
  // Part 1: one workflow with two steps runs to the end.
  console.log('[trial] part 1: run the workflow to the end');
  const run = startWorker('run', 'wf-run', 'executor-a');
  const runExit = await withTimeout(run.exited, 60_000, 'part 1 worker');
  check('part 1 worker exit', runExit, { code: 0, signal: null });
  check('part 1 step counts', counts('wf-run'), { step1: 1, step2Start: 1, step2End: 1 });

  // Part 2: kill the DBOS process during step 2, then recover in a new process.
  console.log('[trial] part 2: kill DBOS with SIGKILL during step 2');
  const crash = startWorker('crash', 'wf-crash', 'executor-b');
  await withTimeout(
    (async () => {
      while (readCount('wf-crash', 'step2-waiting') === 0) await sleep(20);
    })(),
    60_000,
    'step 2 marker',
  );
  crash.child.kill('SIGKILL');
  const crashExit = await crash.exited;
  check('part 2 crash worker exit', crashExit, { code: null, signal: 'SIGKILL' });
  check('part 2 step counts before recovery', counts('wf-crash'), { step1: 1, step2Start: 1, step2End: 0 });

  console.log('[trial] part 2: start a new DBOS process with the same executor ID');
  const recover = startWorker('recover', 'wf-crash', 'executor-b');
  const recoverExit = await withTimeout(recover.exited, 60_000, 'part 2 recovery worker');
  check('part 2 recovery worker exit', recoverExit, { code: 0, signal: null });
  check('part 2 step counts after recovery', counts('wf-crash'), { step1: 1, step2Start: 2, step2End: 1 });

  console.log(`[trial] socket server stats at the end: ${JSON.stringify(server.getStats())}`);
} catch (err) {
  console.log(`[trial] FAIL ${err.message}`);
  failures.push(err.message);
} finally {
  for (const child of children) child.kill('SIGKILL');
  clearInterval(statsTimer);
  await server.stop();
  await db.close();
  rmSync(counterDir, { recursive: true, force: true });
}

console.log(failures.length === 0 ? '[trial] RESULT: all checks passed' : `[trial] RESULT: ${failures.length} check(s) failed`);
process.exit(failures.length === 0 ? 0 : 1);
