// Trial 0011: several instances on one PostgreSQL server. README.md states how to run
// it, and docs/decisions/0011-several-instances.md holds the results.
//
// The script starts PostgreSQL in Docker on 127.0.0.1:55411, and each instance as a
// `zelkova start` process. Each step gets its own database. At the end, the script
// stops each process and removes the container and its volume.
//
// Options: `--only <n>` runs one step. `--quick` leaves out step 1b, the run with the
// default runtime settings, which takes about 90 seconds.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', '..', 'packages', 'cli', 'dist', 'bin.js');
const logs = join(here, 'logs');
mkdirSync(logs, { recursive: true });

const CONTAINER = 'trial-0011-pg';
const IMAGE = 'postgres:17-alpine';
const PG_PORT = 55411;
const ACCOUNT = 'acc_01JTR1A10000000000000000AA';
const MASTER_KEY = randomBytes(32).toString('base64');

/** The short runtime settings of most steps, so that a step takes seconds, not minutes. */
const SHORT = {
  ZELKOVA__RUNTIME__HEARTBEAT: '1s',
  ZELKOVA__RUNTIME__INSTANCE_TIMEOUT: '5s',
  ZELKOVA__RUNTIME__SWEEP_INTERVAL: '1s',
};

const args = process.argv.slice(2);
const only = args.includes('--only') ? Number(args[args.indexOf('--only') + 1]) : null;
const quick = args.includes('--quick');

let failures = 0;
const report = (kind, text, detail) => {
  if (kind === 'FAIL') failures += 1;
  process.stdout.write(`${kind} ${text}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n`);
};
const check = (ok, text, detail) => report(ok ? 'PASS' : 'FAIL', text, detail);
/**
 * A check of a rule of SPECS.md that the trial found broken. If the rule holds, the line
 * is PASS. If not, the line is GAP with the issue that fixes it, and it is no failure of
 * the trial.
 */
const spec = (ok, issue, text, detail) => report(ok ? 'PASS' : `GAP ${issue}`, text, detail);
const info = (text, detail) => report('INFO', text, detail);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => Math.round(ms / 100) / 10;

// ---- PostgreSQL in Docker ----

function docker(...dockerArgs) {
  return execFileSync('docker', dockerArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Runs one query with psql in the container. Returns the rows as arrays of text. */
function sql(db, query) {
  const out = docker('exec', CONTAINER, 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-At', '-F', '|', '-c', query);
  return out === '' ? [] : out.split('\n').map((line) => line.split('|'));
}

async function startPostgres() {
  removePostgres();
  docker('run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=trial', '-p', `127.0.0.1:${PG_PORT}:5432`, IMAGE);
  for (let i = 0; i < 60; i += 1) {
    try {
      // pg_isready answers before the init script ends, so a real query is the test.
      sql('postgres', 'select 1');
      return;
    } catch {
      await sleep(500);
    }
  }
  throw new Error('PostgreSQL did not start.');
}

function removePostgres() {
  try {
    docker('rm', '-f', '-v', CONTAINER);
  } catch {
    // The container does not exist.
  }
}

// ---- Instances and commands ----

const children = new Set();
let ports = 18110;

function baseEnv(db, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('ZELKOVA') || key.startsWith('TRIAL_')) delete env[key];
  return {
    ...env,
    NODE_ENV: 'development',
    ZELKOVA_DATABASE_URL: `postgres://postgres:trial@127.0.0.1:${PG_PORT}/${db}`,
    ZELKOVA_MASTER_KEY_PROVIDER: 'env',
    ZELKOVA_MASTER_KEY: MASTER_KEY,
    ZELKOVA_APP_VERSION: '0.0.0-trial',
    ZELKOVA__SERVER__PUBLIC_URL: 'http://127.0.0.1:18100',
    ...extra,
  };
}

/** Runs `zelkova migrate` with the code of `version`. */
function migrate(db, version, name) {
  const started = Date.now();
  const log = join(logs, `${name}.log`);
  const child = spawn(process.execPath, [cli, 'migrate', '--entry', join(here, 'instance.mjs')], {
    cwd: here,
    env: baseEnv(db, { TRIAL_VERSION: String(version) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  const file = createWriteStream(log);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk;
      file.write(chunk);
    });
  }
  return new Promise((resolve) => {
    child.on('exit', (code) => {
      children.delete(child);
      file.end();
      resolve({ code, ms: Date.now() - started, output, startedAt: started });
    });
  });
}

/** Makes a new database, applies the migrations of `version`, and adds the trial account. */
async function freshDatabase(db, version) {
  sql('postgres', `create database ${db}`);
  const result = await migrate(db, version, `${db}-migrate-v${version}`);
  if (result.code !== 0) throw new Error(`zelkova migrate failed: ${result.output.slice(-2000)}`);
  sql(db, `insert into accounts (id, kind, display_name, email, status, system_role)
    values ('${ACCOUNT}', 'person', 'Trial', 'trial@example.test', 'active', 'member')`);
}

/**
 * Starts one instance with `zelkova start`. Resolves when the control server listens.
 * @returns the instance: its ID, its process, the lines of its log and its exit.
 */
async function startInstance(db, id, { version = 1, settings = SHORT, stepMs = 8000 } = {}) {
  ports += 1;
  const port = ports;
  const controlPort = port + 100;
  const log = join(logs, `${db}-${id}-v${version}-${port}.log`);
  const file = createWriteStream(log);
  const started = Date.now();
  const child = spawn(process.execPath, [cli, 'start', '--entry', join(here, 'instance.mjs')], {
    cwd: here,
    env: baseEnv(db, {
      ...settings,
      ZELKOVA_INSTANCE_ID: id,
      ZELKOVA__SERVER__PORT: String(port),
      TRIAL_VERSION: String(version),
      TRIAL_STEP_MS: String(stepMs),
      TRIAL_CONTROL_PORT: String(controlPort),
      TRIAL_ACCOUNT_ID: ACCOUNT,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const instance = { id, version, child, controlPort, log, lines: [], marks: [], exit: null, readyMs: null };
  // Each stream has its own buffer, so a line of one stream never joins a line of the other.
  const reader = () => {
    let rest = '';
    return (chunk) => {
      file.write(chunk);
      rest += chunk;
      const parts = rest.split('\n');
      rest = parts.pop();
      for (const line of parts) {
        instance.lines.push(line);
        if (line.startsWith('TRIAL ')) instance.marks.push(JSON.parse(line.slice(6)));
      }
    };
  };
  child.stdout.on('data', reader());
  child.stderr.on('data', reader());
  instance.exit = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      children.delete(child);
      file.end();
      resolve({ code, signal, at: Date.now() });
    });
  });
  const ready = await waitFor(() => instance.marks.find((m) => m.event === 'ready'), 60_000, 100, instance.exit);
  if (ready === undefined) throw new Error(`The instance ${id} did not start. Read ${log}.`);
  instance.readyMs = Date.now() - started;
  return instance;
}

async function control(instance, path, body) {
  const res = await fetch(`http://127.0.0.1:${instance.controlPort}${path}`, { method: 'POST', body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path} on ${instance.id}: ${json.error}`);
  return json;
}
const startRun = (instance, workflow, label) => control(instance, '/start', { workflow, input: { label } });
const answer = (instance, runId) => control(instance, '/answer', { runId, value: true });

/**
 * Calls `fn` until it returns a value that is not `undefined`, or until `timeoutMs`.
 * An optional promise, such as the exit of a process, also ends the wait.
 */
async function waitFor(fn, timeoutMs, everyMs = 200, endOn) {
  let ended = false;
  endOn?.then(() => (ended = true));
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined && value !== null && value !== false) return value;
    if (ended || Date.now() > until) return undefined;
    await sleep(everyMs);
  }
}

/** Sends the signal, and resolves with the exit and the time from the signal to the exit. */
async function stop(instance, signal = 'SIGTERM') {
  const sent = Date.now();
  instance.child.kill(signal);
  const exit = await instance.exit;
  return { ...exit, ms: exit.at - sent };
}

const run = (db, id) => {
  const rows = sql(db, `select r.status, r.cancel_reason, r.error_code, r.workflow_version, w.status, w.executor_id, w.queue_name
    from runs r left join dbos.workflow_status w on w.workflow_uuid = r.id where r.id = '${id}'`);
  const [status, cancelReason, errorCode, version, dbosStatus, executor, queue] = rows[0] ?? [];
  return { status, cancelReason, errorCode, version: Number(version), dbosStatus, executor, queue };
};
const instanceRow = (db, id) => {
  const [row] = sql(db, `select stopped_at is not null, recovered_at is not null,
    (extract(epoch from recovered_at) * 1000)::bigint from instances where id = '${id}'`);
  return row === undefined ? undefined : { stopped: row[0] === 't', recovered: row[1] === 't', recoveredAt: Number(row[2]) };
};
const stepMarks = (instances, runId, step, event = 'step') =>
  instances.flatMap((i) => i.marks.filter((m) => m.event === event && m.runId === runId && m.step === step));
/** The instance whose log has the mark, or `undefined`. */
const ranOn = (instances, runId, step, event = 'step') => instances.find((i) => stepMarks([i], runId, step, event).length > 0);
/**
 * As `ranOn`, but waits up to 5 s for the mark. `sql` blocks the event loop, so a mark
 * that the instance wrote before a status change can still wait in its pipe.
 */
const ranOnSoon = (instances, runId, step, event = 'step') => waitFor(() => ranOn(instances, runId, step, event), 5_000, 100);
const recoveryLines = (instance) =>
  instance.lines.filter((l) => l.includes('The sweeper recovered the runs of an instance.')).map((l) => JSON.parse(l));

// ---- The steps ----

/** Step 1: SIGKILL of the instance that runs a step. Another instance finishes the run. */
async function step1(db, label, settings) {
  await freshDatabase(db, 1);
  const a = await startInstance(db, 'trial-a', { settings });
  const b = await startInstance(db, 'trial-b', { settings });
  const { runId } = await startRun(a, 'trial-slow', 'kill');
  const owner = await waitFor(() => ranOn([a, b], runId, 'work', 'step-start'), 30_000);
  const other = owner === a ? b : a;
  await sleep(2_000);
  const killed = await stop(owner, 'SIGKILL');
  const killedAt = killed.at;
  info(`step 1${label}: the instance that ran the step, and the kill 2 s into the step`, { owner: owner.id, other: other.id, exit: killed.signal });

  const done = await waitFor(() => run(db, runId).status === 'succeeded', 240_000, 200);
  const finishedAt = Date.now();
  check(done !== undefined, `step 1${label}: the other instance finishes the run`, run(db, runId));
  const row = instanceRow(db, owner.id);
  check(row?.recovered === true, `step 1${label}: the other instance sets recovered_at of the killed instance`);
  const recovery = recoveryLines(other);
  info(`step 1${label}: the log line of the recovery`, recovery.map(({ instance, reason, runs }) => ({ instance, reason, runs })));
  const reran = stepMarks([other], runId, 'work', 'step-start')[0];
  check(reran !== undefined, `step 1${label}: the step that the kill stopped runs again from its start on the other instance`);
  info(`step 1${label}: the times from the kill, s`, {
    toRecoveredAt: row?.recoveredAt ? seconds(row.recoveredAt - killedAt) : null,
    toStepStartAgain: reran ? seconds(reran.at - killedAt) : null,
    toSucceeded: seconds(finishedAt - killedAt),
    settings: settings === SHORT ? 'heartbeat 1s, instanceTimeout 5s, sweepInterval 1s, step 8 s' : 'defaults: heartbeat 10s, instanceTimeout 60s, sweepInterval 10s, step 8 s',
  });
  await stop(other);
}

/**
 * Step 2: SIGTERM while a run waits for an approval or runs a step, with a full grace and
 * with a platform limit of 10 s. Step 2d pauses an instance with SIGSTOP in a step instead.
 */
async function step2(db) {
  await freshDatabase(db, 1);
  // 2a: no run. The time of a shutdown without work.
  {
    const idle = await startInstance(db, 'trial-idle');
    info('step 2: the time from the spawn of zelkova start to the control server, s', { s: seconds(idle.readyMs) });
    const stopped = await stop(idle);
    info('step 2a: SIGTERM with no run: the time to the exit, s', { s: seconds(stopped.ms), code: stopped.code });
  }
  // 2b: a run waits for an approval. runtime.shutdownGrace is 30s, the default.
  const a = await startInstance(db, 'trial-a');
  const b = await startInstance(db, 'trial-b');
  const { runId } = await startRun(a, 'trial-wait', 'drain');
  await waitFor(() => run(db, runId).status === 'waiting', 30_000);
  const owner = await ranOnSoon([a, b], runId, 'before');
  const other = owner === a ? b : a;
  const stopped = await stop(owner);
  const sentAt = stopped.at - stopped.ms;
  info('step 2b: SIGTERM while a run waits: the time to the exit, s', { s: seconds(stopped.ms), code: stopped.code, grace: '30s' });
  spec(stopped.ms < 10_000, '#645', 'step 2b: the shutdown does not wait runtime.shutdownGrace for a run at a wait (SPECS: "until runs reach a step boundary or a wait")', { ms: stopped.ms });
  const drainLine = owner.lines.find((l) => l.startsWith('Shutting down while'));
  info('step 2b: the DBOS line at the end of the drain', { line: drainLine ?? null });
  check(instanceRow(db, owner.id)?.stopped === true, 'step 2b: the instance sets stopped_at');
  const recovered = await waitFor(() => instanceRow(db, owner.id)?.recovered, 30_000);
  const recoveredAt = instanceRow(db, owner.id)?.recoveredAt;
  check(recovered === true, 'step 2b: the other instance recovers the runs of the stopped instance', {
    sAfterSigterm: seconds(recoveredAt - sentAt),
    sAfterExit: seconds(recoveredAt - stopped.at),
    reason: recoveryLines(other).find((l) => l.instance === owner.id)?.reason,
  });
  spec(recoveredAt >= stopped.at, '#647',
    'step 2b: no other instance recovers the runs while the stopped instance still drains them (runtime.instanceTimeout 5s < runtime.shutdownGrace 30s)');
  const waitsAgain = await waitFor(() => run(db, runId).executor === other.id && run(db, runId).dbosStatus === 'PENDING', 30_000);
  check(waitsAgain === true, 'step 2b: the run waits again on the other instance', run(db, runId));
  check(stepMarks([a, b], runId, 'before').length === 1, 'step 2b: the step before the wait does not run again');
  await answer(other, runId);
  const done = await waitFor(() => run(db, runId).status === 'succeeded', 30_000);
  check(done === true && (await ranOnSoon([other], runId, 'after')) !== undefined, 'step 2b: after the answer, the run finishes on the other instance');

  // 2c: a platform that sends SIGKILL 10 s after SIGTERM. A run at a wait does not hold
  // up the drain (#645), so the run is in a step of 20 s. SIGTERM comes 2 s into the
  // step, so the drain needs 18 s more, and SIGKILL stops the process before its end.
  const c = await startInstance(db, 'trial-c');
  const { runId: runC } = await control(c, '/start', { workflow: 'trial-slow', input: { label: 'platform', ms: 20_000 } });
  const ownerC = await waitFor(() => ranOn([c, other], runC, 'work', 'step-start'), 30_000);
  const restC = ownerC === c ? other : c;
  await sleep(2_000);
  const sent = Date.now();
  ownerC.child.kill('SIGTERM');
  await sleep(10_000);
  ownerC.child.kill('SIGKILL');
  const exitC = await ownerC.exit;
  info('step 2c: SIGTERM 2 s into a step of 20 s, then SIGKILL after 10 s: the exit', { signal: exitC.signal, code: exitC.code, s: seconds(exitC.at - sent) });
  check(exitC.signal === 'SIGKILL', 'step 2c: the drain does not end before SIGKILL');
  check(instanceRow(db, ownerC.id)?.stopped === false, 'step 2c: the instance does not set stopped_at');
  const recoveredC = await waitFor(() => instanceRow(db, ownerC.id)?.recovered, 60_000);
  check(recoveredC === true, 'step 2c: the other instance recovers the instance as lost', {
    sAfterSigterm: seconds(instanceRow(db, ownerC.id).recoveredAt - sent),
    sAfterKill: seconds(instanceRow(db, ownerC.id).recoveredAt - exitC.at),
    reason: recoveryLines(restC).find((l) => l.instance === ownerC.id)?.reason,
  });
  const doneC = await waitFor(() => run(db, runC).status === 'succeeded', 60_000);
  check(doneC === true && (await ranOnSoon([restC], runC, 'work')) !== undefined, 'step 2c: the run finishes on the other instance', run(db, runC));
  check(stepMarks([restC], runC, 'work', 'step-start').length > 0, 'step 2c: the step that the kill stopped runs again from its start on the other instance');
  check(stepMarks([ownerC], runC, 'work').length === 0, 'step 2c: the step does not end on the killed instance');

  // 2d: a slow instance that another instance recovers while it still runs a step. Since
  // #647, the heartbeat continues during the drain, so SIGTERM no longer gives this case.
  // SIGSTOP pauses the instance 2 s into a step of 8 s, as a long pause of a process does.
  // The other instance recovers the paused instance as lost, and it starts the step again.
  // SIGCONT then lets the paused instance end its step first, and DBOS fences it out.
  const d = await startInstance(db, 'trial-d', { stepMs: 8_000 });
  const { runId: runD } = await startRun(d, 'trial-slow', 'fenced');
  const ownerD = await waitFor(() => ranOn([d, restC], runD, 'work', 'step-start'), 30_000);
  const restD = ownerD === d ? restC : d;
  await sleep(2_000);
  ownerD.child.kill('SIGSTOP');
  const pausedAt = Date.now();
  const againD = await waitFor(() => stepMarks([restD], runD, 'work', 'step-start').length > 0, 60_000, 100);
  ownerD.child.kill('SIGCONT');
  check(againD === true, 'step 2d: the other instance recovers the paused instance and starts the step again', {
    paused: ownerD.id,
    other: restD.id,
    sPaused: seconds(Date.now() - pausedAt),
  });
  const endedD = await waitFor(() => stepMarks([ownerD], runD, 'work').length > 0, 10_000, 50);
  await sleep(1_000);
  const fencedD = run(db, runD);
  spec(endedD === true && fencedD.status === 'running' && fencedD.errorCode === '', '#648',
    'step 2d: the paused instance ends its step, DBOS fences it out, and it changes no run record', fencedD);
  info('step 2d: the DBOS line of the fence on the paused instance', {
    line: ownerD.lines.find((l) => l.includes('no longer owned by this execution')) ?? null,
  });
  await waitFor(() => run(db, runD).dbosStatus === 'SUCCESS', 30_000);
  await sleep(1_000);
  const finishedD = run(db, runD);
  spec(finishedD.status === 'succeeded' && finishedD.errorCode === '', '#648',
    'step 2d: the execution that owns the workflow sets the final status (SPECS: a slow instance keeps the outcome single)', finishedD);
  check(stepMarks([restD], runD, 'work').length === 1, 'step 2d: the step also ends on the other instance');
  const stoppedD = await stop(ownerD);
  info('step 2d: SIGTERM of the paused instance after the run: the time to the exit, s', { s: seconds(stoppedD.ms), code: stoppedD.code });
  await stop(restD);

  // 2e: the same SIGTERM, with runtime.instanceTimeout 60s, so no recovery during the drain.
  const long = { ...SHORT, ZELKOVA__RUNTIME__INSTANCE_TIMEOUT: '60s' };
  const e1 = await startInstance(db, 'trial-e1', { settings: long });
  const e2 = await startInstance(db, 'trial-e2', { settings: long });
  const { runId: runE } = await startRun(e1, 'trial-slow', 'drain-step-long');
  const ownerE = await waitFor(() => ranOn([e1, e2], runE, 'work', 'step-start'), 30_000);
  const restE = ownerE === e1 ? e2 : e1;
  await sleep(2_000);
  const stoppedE = await stop(ownerE);
  info('step 2e: SIGTERM 2 s into a step of 8 s, instanceTimeout 60s: the time to the exit, s', { s: seconds(stoppedE.ms), code: stoppedE.code });
  const finishedE = run(db, runE);
  check(finishedE.status === 'succeeded' && stepMarks([restE], runE, 'work', 'step-start').length === 0,
    'step 2e: the drain lets the step and the rest of the run finish on the stopped instance', finishedE);
  await stop(restE);
}

/** Step 3: a rolling upgrade from version 1 to version 2 of `trial-wait` while runs wait. */
async function step3(db) {
  await freshDatabase(db, 1);
  const a = await startInstance(db, 'trial-a', { version: 1 });
  const b = await startInstance(db, 'trial-b', { version: 1 });
  const r1 = (await startRun(a, 'trial-wait', 'r1')).runId;
  const r2 = (await startRun(b, 'trial-wait', 'r2')).runId;
  await waitFor(() => run(db, r1).status === 'waiting' && run(db, r2).status === 'waiting', 30_000);

  const m = await migrate(db, 2, `${db}-migrate-v2`);
  info('step 3: zelkova migrate with version 2 while two version 1 instances run', { code: m.code, s: seconds(m.ms) });
  const cancelled = [r1, r2].map((id) => run(db, id));
  check(cancelled.every((r) => r.status === 'cancelled' && r.cancelReason === 'upgrade' && r.dbosStatus === 'CANCELLED'),
    'step 3: the upgrade hook cancels both waiting version 1 runs and their DBOS workflows', cancelled);

  // The rolling restart: A first. The new A keeps the same instance ID, as a StatefulSet pod does.
  const stopA = await stop(a);
  info('step 3: SIGTERM of the old A after the cancel: the time to the exit, s', { s: seconds(stopA.ms) });
  const a2 = await startInstance(db, 'trial-a', { version: 2 });
  // The old B still runs version 1 and admits a run at version 1.
  const r3 = (await startRun(b, 'trial-wait', 'r3-old-instance')).runId;
  const r4 = (await startRun(a2, 'trial-wait', 'r4-new-instance')).runId;
  await waitFor(() => run(db, r3).status === 'waiting' && run(db, r4).status === 'waiting', 30_000);
  info('step 3: a run that the old B admits after the migrate', { ...run(db, r3), ranOn: (await ranOnSoon([a2, b], r3, 'before'))?.id });
  info('step 3: a run that the new A admits', { ...run(db, r4), ranOn: (await ranOnSoon([a2, b], r4, 'before'))?.id });
  check(run(db, r3).version === 1 && ranOn([b], r3, 'before') !== undefined, 'step 3: the old instance admits and runs a version 1 run after the migrate');
  check(run(db, r4).version === 2 && ranOn([a2], r4, 'before') !== undefined, 'step 3: only the new instance runs the version 2 run');
  // Five sweeps of the new A. SPECS sweeper task 4 would cancel r3 here.
  await sleep(6_000);
  spec(run(db, r3).status === 'cancelled' && run(db, r3).cancelReason === 'upgrade', '#613',
    'step 3: the sweeper of the new A cancels the version 1 run that the old B admitted (SPECS: Upgrades)', run(db, r3));

  // B next.
  const stopB = await stop(b);
  info('step 3: SIGTERM of the old B with its version 1 run waiting: the time to the exit, s', { s: seconds(stopB.ms) });
  const b2 = await startInstance(db, 'trial-b', { version: 2 });
  await sleep(6_000);
  const after = run(db, r3);
  info('step 3: the version 1 run after the new B starts with the same instance ID', after);
  info('step 3: so the version 1 run stays waiting, and DBOS keeps its workflow in the queue trial-wait@1, which no instance reads',
    { stuck: after.status === 'waiting' && after.dbosStatus === 'ENQUEUED' && after.queue === 'trial-wait@1' });
  let answerResult;
  try {
    answerResult = await answer(a2, r3);
  } catch (error) {
    answerResult = { error: error.message };
  }
  await sleep(4_000);
  info('step 3: an answer to the version 1 run, and the run 4 s later', { answer: answerResult, run: run(db, r3) });
  await answer(a2, r4);
  check((await waitFor(() => run(db, r4).status === 'succeeded', 30_000)) === true, 'step 3: the version 2 run finishes after its answer');
  // Cleanup with SIGKILL: a SIGTERM waits 30 s for each waiting run.
  await stop(a2, 'SIGKILL');
  await stop(b2, 'SIGKILL');
}

/** Step 4: recovery of a run whose workflow@version the recovering instance does not register. */
async function step4(db) {
  await freshDatabase(db, 1);
  // A step of 20 s, so the step still runs when B has started and the kill comes.
  const a = await startInstance(db, 'trial-a', { version: 1, stepMs: 20_000 });
  // The migrate of version 2 runs while the old A runs. A then admits a run at version 1.
  const m = await migrate(db, 2, `${db}-migrate-v2`);
  if (m.code !== 0) throw new Error('zelkova migrate failed.');
  // B starts after A took both runs, so B cannot take a run from the queue first.
  const runId = (await startRun(a, 'trial-wait', 'orphan')).runId;
  const slowId = (await startRun(a, 'trial-slow', 'orphan-step')).runId;
  await waitFor(() => run(db, runId).status === 'waiting', 30_000);
  const slowOwner = await waitFor(() => ranOn([a], slowId, 'work', 'step-start'), 30_000);
  check(slowOwner === a, 'step 4: the old A runs the step of trial-slow before the kill');
  const b = await startInstance(db, 'trial-b', { version: 2 });
  info('step 4: the version 1 run before the kill', run(db, runId));
  const killed = await stop(a, 'SIGKILL');
  const recovered = await waitFor(() => instanceRow(db, a.id)?.recovered, 30_000);
  // The sweeper writes its log line after it sets recovered_at.
  await waitFor(() => recoveryLines(b).length > 0, 5_000, 100);
  check(recovered === true, 'step 4: the version 2 instance recovers the killed version 1 instance', {
    sAfterKill: seconds(instanceRow(db, a.id).recoveredAt - killed.at),
    log: recoveryLines(b).map(({ instance, reason, runs }) => ({ instance, reason, runs })),
  });
  const slowDone = await waitFor(() => run(db, slowId).status === 'succeeded', 60_000);
  check(slowDone === true && ranOn([b], slowId, 'work', 'step-start') !== undefined,
    'step 4: a run of a workflow version that both instances have runs its step again and finishes on the version 2 instance');
  await sleep(35_000);
  const stuck = run(db, runId);
  info('step 4: the version 1 run 35 s after the recovery (sweeper task 5 checks runs older than 30 s)', stuck);
  spec(stuck.status !== 'waiting' || stuck.executor === b.id, '#613',
    'step 4: the version 2 instance resumes the run or cancels it (SPECS: Recovery without Conductor, sweeper task 4)', stuck);
  info('step 4: so the run stays waiting in Zelkova, and DBOS keeps it ENQUEUED in a queue that no instance reads',
    { stuck: stuck.status === 'waiting' && stuck.dbosStatus === 'ENQUEUED' && stuck.queue === 'trial-wait@1' });
  const unknownLines = b.lines.filter((l) => /trial-wait@1/.test(l) && !l.startsWith('TRIAL'));
  info('step 4: the lines of the version 2 instance that name trial-wait@1', { count: unknownLines.length, first: unknownLines[0]?.slice(0, 300) ?? null });

  // An instance with the version 1 code takes the run from its queue.
  const c = await startInstance(db, 'trial-c', { version: 1 });
  const resumed = await waitFor(() => run(db, runId).executor === 'trial-c' && run(db, runId).dbosStatus === 'PENDING', 30_000);
  check(resumed === true, 'step 4: a new instance with the version 1 code takes the run from the queue', run(db, runId));
  await answer(c, runId);
  check((await waitFor(() => run(db, runId).status === 'succeeded', 30_000)) === true, 'step 4: the run then finishes after its answer');
  await stop(b, 'SIGKILL');
  await stop(c, 'SIGKILL');
}

/** Step 5: two `zelkova migrate` commands at the same time. */
async function step5(db) {
  // 5a: an empty database.
  sql('postgres', `create database ${db}`);
  const [one, two] = await Promise.all([migrate(db, 1, `${db}-migrate-1`), migrate(db, 1, `${db}-migrate-2`)]);
  const applied = (output) => Number(/Applied (\d+) migration/.exec(output)?.[1] ?? 0);
  info('step 5a: two migrate commands on an empty database', [one, two].map((r) => ({ code: r.code, s: seconds(r.ms), applied: applied(r.output), none: r.output.includes('no pending') })));
  const [[total, distinct]] = sql(db, 'select count(*), count(distinct id) from schema_migrations');
  spec(one.code === 0 && two.code === 0, '#646', 'step 5a: both commands end with exit code 0 (SPECS: a second migrate waits for the lock)');
  const failed = [one, two].find((r) => r.code !== 0);
  if (failed !== undefined) info('step 5a: the last line of the command that failed', { line: failed.output.trim().split('\n').pop() });
  check(total === distinct && applied(one.output) + applied(two.output) === Number(total), 'step 5a: each migration is applied once', { rows: Number(total) });
  const [[dbosTables]] = sql(db, "select count(*) from information_schema.tables where table_schema = 'dbos'");
  info('step 5a: the DBOS tables after the two commands', { tables: Number(dbosTables) });

  // 5b: two migrate commands with version 2 while version 1 runs wait.
  sql(db, `insert into accounts (id, kind, display_name, email, status, system_role)
    values ('${ACCOUNT}', 'person', 'Trial', 'trial@example.test', 'active', 'member')`);
  const a = await startInstance(db, 'trial-a', { version: 1 });
  const ids = [];
  for (const label of ['m1', 'm2', 'm3']) ids.push((await startRun(a, 'trial-wait', label)).runId);
  await waitFor(() => ids.every((id) => run(db, id).status === 'waiting'), 30_000);
  const [three, four] = await Promise.all([migrate(db, 2, `${db}-migrate-3`), migrate(db, 2, `${db}-migrate-4`)]);
  info('step 5b: two migrate commands with version 2 while three version 1 runs wait', [three, four].map((r) => ({ code: r.code, s: seconds(r.ms) })));
  check(three.code === 0 && four.code === 0, 'step 5b: both commands end with exit code 0');
  check(ids.every((id) => run(db, id).status === 'cancelled' && run(db, id).cancelReason === 'upgrade'), 'step 5b: each version 1 run is cancelled with the reason upgrade');
  const [[stateEntries]] = sql(db, `select count(*) from logs where kind = 'run.state' and run_id in (${ids.map((id) => `'${id}'`).join(',')})
    and meta->>'to' = 'cancelled'`);
  check(Number(stateEntries) === 3, 'step 5b: the log has one run.state entry to cancelled for each run', { entries: Number(stateEntries) });
  await stop(a, 'SIGKILL');
}

// ---- Main ----

const steps = [
  ['1', () => step1('s1a', 'a', SHORT)],
  ['1', () => (quick ? info('step 1b: left out with --quick') : step1('s1b', 'b', {}))],
  ['2', () => step2('s2')],
  ['3', () => step3('s3')],
  ['4', () => step4('s4')],
  ['5', () => step5('s5')],
];

let crashed = null;
try {
  await startPostgres();
  info('the PostgreSQL server', { image: IMAGE, version: sql('postgres', 'show server_version')[0][0], port: `127.0.0.1:${PG_PORT}` });
  info('the versions', {
    node: process.version,
    core: JSON.parse(readFileSync(join(here, '..', '..', 'packages', 'core', 'package.json'), 'utf8')).version,
  });
  for (const [n, fn] of steps) {
    if (only !== null && String(only) !== n) continue;
    process.stdout.write(`== step ${n}\n`);
    try {
      await fn();
    } catch (error) {
      report('FAIL', `step ${n} stopped with an error: ${error.message}`);
    }
    for (const child of children) child.kill('SIGKILL');
  }
} catch (error) {
  crashed = error;
} finally {
  for (const child of children) child.kill('SIGKILL');
  removePostgres();
}
if (crashed !== null) {
  process.stdout.write(`RESULT: the trial stopped: ${crashed.message}\n`);
  process.exit(1);
}
process.stdout.write(failures === 0 ? 'RESULT: all checks passed\n' : `RESULT: ${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
