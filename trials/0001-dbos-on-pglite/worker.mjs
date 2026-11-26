// One DBOS process for the trial. The parent process (trial.mjs) owns PGlite and
// its socket server, and starts this file as a child process.
//
// Arguments: <mode> <workflowID>
//   run      start the workflow and wait for its result
//   crash    start the workflow; step 2 writes a marker and then waits forever,
//            so that the parent can kill this process during step 2
//   recover  launch DBOS only; DBOS recovers the pending workflows of its
//            executor ID, and this process waits for the result
//
// Environment: DATABASE_URL, COUNTER_DIR, EXECUTOR_ID, POOL_SIZE.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { DBOS } from '@dbos-inc/dbos-sdk';

const [mode, workflowID] = process.argv.slice(2);
const counterDir = process.env.COUNTER_DIR;

// Each counter is a file with one line for each time that a step body ran. The
// file is outside DBOS, so it shows how often each body really ran.
function count(name) {
  appendFileSync(join(counterDir, `${workflowID}.${name}`), `${process.pid}\n`);
}

async function stepOne() {
  count('step1');
  return 'one';
}

async function stepTwo() {
  count('step2-start');
  if (mode === 'crash') {
    // The parent sees this marker and sends SIGKILL.
    count('step2-waiting');
    await new Promise(() => {});
  }
  count('step2-end');
  return 'two';
}

async function twoSteps(input) {
  const a = await DBOS.runStep(stepOne, { name: 'stepOne' });
  const b = await DBOS.runStep(stepTwo, { name: 'stepTwo' });
  return `${input}:${a}+${b}`;
}

// Diagnostic only, not a supported setup. DBOS holds its background-jobs lock in
// an open transaction for up to 60 s, and the socket server then gives the one
// PGlite session to that transaction alone. This patch skips the lock, as DBOS
// itself does on CockroachDB, so that the trial can show what fails next.
if (process.env.BYPASS_BACKGROUND_LOCK === 'true') {
  const { SystemDatabase } = await import('@dbos-inc/dbos-sdk/internal/system_database');
  SystemDatabase.prototype.backgroundJobLock = async (_jobName, callback) => callback(() => Promise.resolve());
  console.log(`[worker ${mode}] diagnostic patch: no background-jobs lock`);
}

const twoStepsWorkflow = DBOS.registerWorkflow(twoSteps, { name: 'twoSteps' });

const poolSize = Number(process.env.POOL_SIZE ?? '10');
DBOS.setConfig({
  name: 'trial-0001',
  systemDatabaseUrl: process.env.DATABASE_URL,
  systemDatabasePoolSize: poolSize,
  executorID: process.env.EXECUTOR_ID,
  applicationVersion: 'trial-v1',
  logLevel: process.env.DBOS_LOG_LEVEL ?? 'warn',
  useListenNotify: process.env.USE_LISTEN_NOTIFY !== 'false',
});

const t0 = Date.now();
await DBOS.launch();
console.log(`[worker ${mode}] DBOS launched in ${Date.now() - t0} ms (pool ${poolSize})`);

let result;
if (mode === 'recover') {
  result = await DBOS.retrieveWorkflow(workflowID).getResult();
} else {
  const handle = await DBOS.startWorkflow(twoStepsWorkflow, { workflowID })('input');
  result = await handle.getResult();
}
console.log(`[worker ${mode}] result: ${JSON.stringify(result)}`);

const steps = await DBOS.listWorkflowSteps(workflowID);
console.log(
  `[worker ${mode}] saved steps: ${JSON.stringify(steps.map((s) => ({ id: s.functionID, name: s.name, output: s.output })))}`,
);
const [status] = await DBOS.listWorkflows({ workflowIDs: [workflowID] });
console.log(`[worker ${mode}] status: ${status.status}, executor: ${status.executorId}, recovery attempts: ${status.recoveryAttempts}`);

await DBOS.shutdown();
process.exit(0);
