// Trial 0001, part 3: PGlite, its socket server and DBOS in one process, as the
// testing module would run them. The workflow runs to the end. Then DBOS shuts
// down and launches again in the same process, and a second workflow runs.
//
// Run: node inprocess.mjs
// Environment (optional): POOL_SIZE, USE_LISTEN_NOTIFY, BYPASS_BACKGROUND_LOCK.
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { DBOS } from '@dbos-inc/dbos-sdk';

const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 100 });
await server.start();

// Diagnostic only: the same patch as in worker.mjs.
if (process.env.BYPASS_BACKGROUND_LOCK === 'true') {
  const { SystemDatabase } = await import('@dbos-inc/dbos-sdk/internal/system_database');
  SystemDatabase.prototype.backgroundJobLock = async (_jobName, callback) => callback(() => Promise.resolve());
  console.log('[inprocess] diagnostic patch: no background-jobs lock');
}

const ran = { step1: 0, step2: 0 };
async function twoSteps(input) {
  const a = await DBOS.runStep(async () => (ran.step1++, 'one'), { name: 'stepOne' });
  const b = await DBOS.runStep(async () => (ran.step2++, 'two'), { name: 'stepTwo' });
  return `${input}:${a}+${b}`;
}
const workflow = DBOS.registerWorkflow(twoSteps, { name: 'twoSteps' });

DBOS.setConfig({
  name: 'trial-0001-inprocess',
  systemDatabaseUrl: `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`,
  systemDatabasePoolSize: Number(process.env.POOL_SIZE ?? '10'),
  useListenNotify: process.env.USE_LISTEN_NOTIFY !== 'false',
  applicationVersion: 'trial-v1',
  logLevel: 'warn',
});

const timer = setTimeout(() => {
  console.log('[inprocess] FAIL: no result after 60 s');
  process.exit(1);
}, 60_000);

let ok = true;
for (const workflowID of ['wf-in-1', 'wf-in-2']) {
  await DBOS.launch();
  const result = await (await DBOS.startWorkflow(workflow, { workflowID })('input')).getResult();
  console.log(`[inprocess] ${workflowID} result: ${JSON.stringify(result)}`);
  ok &&= result === 'input:one+two';
  await DBOS.shutdown();
}
clearTimeout(timer);
console.log(`[inprocess] step bodies ran: ${JSON.stringify(ran)}`);
ok &&= ran.step1 === 2 && ran.step2 === 2;
await server.stop();
await db.close();
console.log(ok ? '[inprocess] RESULT: all checks passed' : '[inprocess] RESULT: a check failed');
process.exit(ok ? 0 : 1);
