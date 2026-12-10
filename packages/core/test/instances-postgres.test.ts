import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DBOSClient } from '@dbos-inc/dbos-sdk';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createIdGenerator, systemClock } from '../src/contracts/index.js';
import { SERVER_URL, checkServer, exited, parseLine } from './support/postgres.js';

// The opt-in test of milestone 6 (#618): two or three instance processes of `zelkova start`
// on a real PostgreSQL server with the real DBOS. It runs router acceptance tests 3, 4, 5,
// 32 and 45 of SPECS.md, and a `zelkova migrate` and a rolling restart while runs wait for
// an approval. Two last cases check that a cancelled waiting run on a live instance ends
// CANCELLED in DBOS, also when the run ends before the engine cancel (#679).
// `support/postgres-report-instance.mjs` is the entry file of each instance.
//
// The test runs only when ZELKOVA_TEST_POSTGRES_URL names a server on this computer.
// Never give it a cloud database. Each case creates its own database on the server, and
// the test drops each one at the end. The user of the URL needs the CREATEDB right. Run
// `pnpm build` first, because each instance runs the build of the core and of the CLI.
// A PostgreSQL server in Docker, on the loopback address only:
//
//   docker run -d --name zelkova-test-pg-618 -e POSTGRES_PASSWORD=postgres \
//     -p 127.0.0.1:55618:5432 postgres:17-alpine
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55618/postgres \
//     pnpm vitest run packages/core/test/instances-postgres.test.ts
//   docker rm -f -v zelkova-test-pg-618

const ENTRY = fileURLToPath(new URL('./support/postgres-report-instance.mjs', import.meta.url));
const CLI = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
/** Short runtime settings, so that a recovery takes seconds, not minutes. */
const RUNTIME = { ZELKOVA__RUNTIME__HEARTBEAT: '1s', ZELKOVA__RUNTIME__INSTANCE_TIMEOUT: '5s', ZELKOVA__RUNTIME__SWEEP_INTERVAL: '1s' };

const children = new Set<ChildProcess>();
const databases: string[] = [];
const masterKey = randomBytes(32).toString('base64');
let admin: pg.Client;
let dir: string;

/** One instance process. */
interface Instance {
  id: string;
  child: ChildProcess;
  controlPort: number;
}

/** The database of one case, its client and its calls file. */
interface Case {
  url: string;
  db: pg.Client;
  calls: string;
  account: string;
}
let current: Case | undefined;

/** A free TCP port on the loopback address. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0));
    });
  });
}

/** Runs the command line with the entry file. `lines` gets each line of its standard output. */
function cli(command: 'migrate' | 'start', c: Case, env: Record<string, string>, lines: string[] = []): ChildProcess {
  const child = spawn(process.execPath, [CLI, command, '--entry', ENTRY], {
    cwd: dir,
    env: {
      PATH: process.env['PATH'] ?? '',
      NODE_ENV: 'development',
      ZELKOVA_DATABASE_URL: c.url,
      ZELKOVA_MASTER_KEY: masterKey,
      ZELKOVA_APP_VERSION: '0.0.0-m6',
      ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080',
      CALLS_FILE: c.calls,
      M6_ACCOUNT: c.account,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let rest = '';
  const read = (chunk: Buffer): void => {
    const parts = (rest + chunk.toString('utf8')).split('\n');
    rest = parts.pop() ?? '';
    lines.push(...parts);
  };
  child.stdout!.on('data', read);
  child.stderr!.on('data', read);
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

/** Runs `zelkova migrate` with the code of `version`. Resolves with the exit code and the output. */
async function migrate(c: Case, version: number): Promise<{ code: number | null; output: string }> {
  const lines: string[] = [];
  const code = await exited(cli('migrate', c, { M6_VERSION: String(version) }, lines));
  return { code, output: lines.join('\n') };
}

/** Starts an instance with `zelkova start`. Resolves when its control server listens. */
async function start(c: Case, id: string, version: number, extra: Record<string, string> = {}): Promise<Instance> {
  const controlPort = await freePort();
  const lines: string[] = [];
  const child = cli(
    'start',
    c,
    { ...RUNTIME, ZELKOVA_INSTANCE_ID: id, ZELKOVA__SERVER__PORT: String(await freePort()), M6_VERSION: String(version), M6_CONTROL_PORT: String(controlPort), ...extra },
    lines,
  );
  await expect
    .poll(() => child.exitCode !== null || lines.some((line) => parseLine<{ ready: number }>(line)?.ready === controlPort), { timeout: 60_000, interval: 100 })
    .toBe(true);
  if (child.exitCode !== null) throw new Error(`The instance ${id} stopped at startup:\n${lines.join('\n')}`);
  return { id, child, controlPort };
}

/** Sends the signal, and resolves with the exit code and the signal of the process. */
async function stop(instance: Instance, signal: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    instance.child.exitCode !== null || instance.child.signalCode !== null
      ? resolve({ code: instance.child.exitCode, signal: instance.child.signalCode })
      : instance.child.once('exit', (code, sig) => resolve({ code, signal: sig })),
  );
  instance.child.kill(signal);
  return exit;
}

async function control(instance: Instance, path: '/start' | '/answer', body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${instance.controlPort}${path}`, { method: 'POST', body: JSON.stringify(body) });
  const json = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`${path} on ${instance.id}: ${String(json['error'])}`);
  return json;
}

async function startRun(instance: Instance, workflow: string, input: Record<string, unknown>): Promise<{ runId: string }> {
  return (await control(instance, '/start', { workflow, input })) as { runId: string };
}

const approve = (instance: Instance, runId: string): Promise<Record<string, unknown>> => control(instance, '/answer', { runId, value: { approve: true } });

/** The run record and its DBOS workflow. */
async function run(c: Case, id: string): Promise<{ status?: string; cancelReason?: string | null; version?: number; dbosStatus?: string | null; executor?: string | null }> {
  const result = await c.db.query<{ status: string; cancel_reason: string | null; workflow_version: number; dbos_status: string | null; executor_id: string | null }>(
    `select r.status, r.cancel_reason, r.workflow_version, w.status as dbos_status, w.executor_id
       from runs r left join dbos.workflow_status w on w.workflow_uuid = r.id where r.id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row === undefined
    ? {}
    : { status: row.status, cancelReason: row.cancel_reason, version: row.workflow_version, dbosStatus: row.dbos_status, executor: row.executor_id };
}

/** Each call of a step body of the run, as `<step> <instance ID>`. */
async function calls(c: Case, runId: string): Promise<string[]> {
  if (!existsSync(c.calls)) return [];
  return (await readFile(c.calls, 'utf8'))
    .split('\n')
    .filter((line) => line.endsWith(` ${runId}`))
    .map((line) => line.slice(0, line.lastIndexOf(' ')));
}

/** The instance that ran the step of the run, or `undefined`. */
async function ranOn(c: Case, runId: string, step: string, instances: Instance[]): Promise<Instance | undefined> {
  const line = (await calls(c, runId)).find((entry) => entry.startsWith(`${step} `));
  return instances.find((i) => line === `${step} ${i.id}`);
}

async function recoveredAt(c: Case, id: string): Promise<Date | null | undefined> {
  return (await c.db.query<{ recovered_at: Date | null }>('select recovered_at from instances where id = $1', [id])).rows[0]?.recovered_at;
}

/** A new database with the migrations of version 1 and one account. */
async function newCase(): Promise<Case> {
  const name = `zelkova_m6_${randomBytes(6).toString('hex')}`;
  await admin.query(`create database ${name}`);
  databases.push(name);
  const url = new URL(SERVER_URL!);
  url.pathname = `/${name}`;
  const c: Case = { url: url.toString(), db: new pg.Client({ connectionString: url.toString() }), calls: join(dir, `${name}.calls`), account: createIdGenerator(systemClock)('acc') };
  const migrated = await migrate(c, 1);
  expect(migrated.code, migrated.output).toBe(0);
  await c.db.connect();
  await c.db.query(`insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`, [
    c.account,
  ]);
  current = c;
  return c;
}

const poll = { timeout: 90_000, interval: 250 };

describe.skipIf(SERVER_URL === undefined)('milestone 6: two instance processes on a real PostgreSQL server', () => {
  beforeAll(async () => {
    checkServer();
    if (!existsSync(CLI)) throw new Error('The build of @zelkovajs/cli is missing. Run `pnpm build` first.');
    admin = new pg.Client({ connectionString: SERVER_URL });
    await admin.connect();
    dir = await mkdtemp(join(tmpdir(), 'zelkova-m6-'));
  }, 60_000);

  afterEach(async () => {
    for (const child of children) child.kill('SIGKILL');
    await Promise.all([...children].map(exited));
    await current?.db.end();
    current = undefined;
  }, 60_000);

  afterAll(async () => {
    if (admin !== undefined) {
      for (const name of databases) await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('router test 3: each of ten queued runs executes on exactly one of three instances', async () => {
    const c = await newCase();
    const instances = [await start(c, 'instance-a', 1), await start(c, 'instance-b', 1), await start(c, 'instance-c', 1)];

    const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => startRun(instances[i % 3]!, 'quick', {})));
    for (const { runId } of ids) await expect.poll(async () => (await run(c, runId)).status, poll).toBe('succeeded');
    for (const { runId } of ids) {
      const lines = await calls(c, runId);
      expect(lines).toHaveLength(2);
      const [first, second] = lines;
      expect(first).toMatch(/^work-start /);
      expect(second).toBe(`work ${first!.slice('work-start '.length)}`);
    }
  }, 180_000);

  it('router test 4: a workflow with concurrency 1 has at most one running run on two instances', async () => {
    const c = await newCase();
    // DBOS refuses a workflow concurrency below runtime.maxRunning (#678). So each instance
    // runs one run at a time. Without the limit of the workflow, the two instances could
    // still run two runs at once.
    const single = { M6_SINGLE: '1', ZELKOVA__RUNTIME__MAX_RUNNING: '1' };
    const a = await start(c, 'instance-a', 1, single);
    const b = await start(c, 'instance-b', 1, single);

    const ids = await Promise.all([startRun(a, 'single', {}), startRun(b, 'single', {}), startRun(a, 'single', {})]);
    for (const { runId } of ids) await expect.poll(async () => (await run(c, runId)).status, poll).toBe('succeeded');
    // In the calls file, the end of each step comes before the start of the next one.
    const order = (await readFile(c.calls, 'utf8')).trim().split('\n');
    expect(order).toHaveLength(6);
    for (let i = 0; i < order.length; i += 2) {
      const [, , runId] = order[i]!.split(' ');
      expect(order[i]).toMatch(/^work-start /);
      expect(order[i + 1]).toMatch(new RegExp(`^work \\S+ ${runId}$`));
    }
  }, 180_000);

  it('router test 5: after a SIGKILL of its instance in the third step, the other instance finishes the run', async () => {
    const c = await newCase();
    const a = await start(c, 'instance-a', 1);
    const b = await start(c, 'instance-b', 1);

    // The run does not wait. Its first execution of `save-report` never ends.
    const { runId } = await startRun(a, 'report', { label: 'kr 2026-11', approval: false, holdSave: true });
    await expect.poll(() => ranOn(c, runId, 'save-report-start', [a, b]), poll).toBeDefined();
    const owner = (await ranOn(c, runId, 'save-report-start', [a, b]))!;
    const other = owner === a ? b : a;
    expect((await stop(owner, 'SIGKILL')).signal).toBe('SIGKILL');

    await expect.poll(async () => (await run(c, runId)).status, poll).toBe('succeeded');
    expect(await recoveredAt(c, owner.id)).toBeInstanceOf(Date);
    // Steps one and two ran once each. The third step ran again from its start on the other instance.
    expect(await calls(c, runId)).toEqual([
      `load-sales ${owner.id}`,
      `draft ${owner.id}`,
      `save-report-start ${owner.id}`,
      `save-report-start ${other.id}`,
      `save-report ${other.id}`,
    ]);
  }, 180_000);

  it('router test 32: a waiting run whose instance is killed waits again on the other instance, and continues there after the answer', async () => {
    const c = await newCase();
    const a = await start(c, 'instance-a', 1);
    const b = await start(c, 'instance-b', 1);

    const { runId } = await startRun(a, 'report', { label: 'kr 2026-11' });
    await expect.poll(async () => (await run(c, runId)).status, poll).toBe('waiting');
    const owner = (await ranOn(c, runId, 'draft', [a, b]))!;
    const other = owner === a ? b : a;
    await stop(owner, 'SIGKILL');

    // The sweeper of the other instance recovers the run, and the run waits there.
    await expect.poll(async () => run(c, runId), poll).toMatchObject({ status: 'waiting', dbosStatus: 'PENDING', executor: other.id });
    await approve(other, runId);
    await expect.poll(async () => (await run(c, runId)).status, poll).toBe('succeeded');
    expect(await calls(c, runId)).toEqual([`load-sales ${owner.id}`, `draft ${owner.id}`, `save-report-start ${other.id}`, `save-report ${other.id}`]);
  }, 180_000);

  it('zelkova migrate and a rolling restart while runs wait for an approval, and router test 45', async () => {
    const c = await newCase();
    const a = await start(c, 'instance-a', 1);
    const b = await start(c, 'instance-b', 1);

    // `report` keeps version 1 in the new code. `summary` gets version 2.
    const kept = (await startRun(a, 'report', { label: 'kept' })).runId;
    const changed = (await startRun(b, 'summary', { label: 'changed' })).runId;
    await expect.poll(async () => [(await run(c, kept)).status, (await run(c, changed)).status], poll).toEqual(['waiting', 'waiting']);

    // The migrate of the new code runs while the old instances run.
    const migrated = await migrate(c, 2);
    expect(migrated.code, migrated.output).toBe(0);
    expect(await run(c, changed)).toMatchObject({ status: 'cancelled', cancelReason: 'upgrade', dbosStatus: 'CANCELLED' });
    expect(await run(c, kept)).toMatchObject({ status: 'waiting', version: 1 });

    // An old instance still admits a run at version 1 after the migrate.
    const old = (await startRun(a, 'summary', { label: 'old' })).runId;
    await expect.poll(async () => run(c, old), poll).toMatchObject({ status: 'waiting', version: 1 });

    // The rolling restart: A first. B recovers the runs of the stopped A, and each run waits on B.
    expect(await stop(a, 'SIGTERM')).toEqual({ code: 0, signal: null });
    for (const id of [kept, old]) {
      await expect.poll(async () => run(c, id), poll).toMatchObject({ status: 'waiting', dbosStatus: 'PENDING', executor: b.id });
    }

    // Router test 45: B, with the version 1 run at its wait, is killed. The new A has version 2 only.
    await stop(b, 'SIGKILL');
    const a2 = await start(c, 'instance-a', 2);
    await expect.poll(() => recoveredAt(c, b.id), poll).toBeInstanceOf(Date);
    // Sweeper task 4 of the new A cancels the version 1 run.
    await expect.poll(async () => run(c, old), poll).toMatchObject({ status: 'cancelled', cancelReason: 'upgrade', dbosStatus: 'CANCELLED' });

    // The run of the kept version waits again on the new A, and continues after the answer.
    await expect.poll(async () => run(c, kept), poll).toMatchObject({ status: 'waiting', dbosStatus: 'PENDING', executor: a2.id });
    const b2 = await start(c, 'instance-b', 2);
    await approve(b2, kept);
    await expect.poll(async () => (await run(c, kept)).status, poll).toBe('succeeded');
    const keptCalls = await calls(c, kept);
    expect(keptCalls.filter((line) => line.startsWith('load-sales '))).toHaveLength(1);
    expect(keptCalls.filter((line) => line.startsWith('draft '))).toHaveLength(1);

    // A new run of the changed workflow runs at version 2 on the new instances.
    const fresh = (await startRun(b2, 'summary', { label: 'fresh' })).runId;
    await expect.poll(async () => run(c, fresh), poll).toMatchObject({ status: 'waiting', version: 2 });
    await approve(a2, fresh);
    await expect.poll(async () => run(c, fresh), poll).toMatchObject({ status: 'succeeded', version: 2 });
  }, 300_000);

  it('sweeper task 4 cancels a run that waits on a live instance, and its DBOS workflow ends CANCELLED (#679)', async () => {
    const c = await newCase();
    const b = await start(c, 'instance-b', 1);
    // The old instance B admits a run at version 1 after the migrate of version 2.
    expect((await migrate(c, 2)).code).toBe(0);
    const { runId } = await startRun(b, 'summary', { label: 'old' });
    await expect.poll(async () => run(c, runId), poll).toMatchObject({ status: 'waiting', dbosStatus: 'PENDING', executor: b.id, version: 1 });

    // The new instance has version 2 only. Its sweeper task 4 cancels the run while B still executes it.
    await start(c, 'instance-a', 2);
    await expect.poll(async () => run(c, runId), poll).toMatchObject({ status: 'cancelled', cancelReason: 'upgrade', dbosStatus: 'CANCELLED' });
    await stop(b, 'SIGKILL');
    expect(await run(c, runId)).toMatchObject({ status: 'cancelled', dbosStatus: 'CANCELLED' });
  }, 180_000);

  it('a waiting run on a live instance ends CANCELLED in DBOS when it ends before the engine cancel (#679)', async () => {
    const c = await newCase();
    const b = await start(c, 'instance-b', 1);
    const { runId } = await startRun(b, 'report', { label: 'kr 2026-11' });
    await expect.poll(async () => run(c, runId), poll).toMatchObject({ status: 'waiting', dbosStatus: 'PENDING', executor: b.id });
    const waitId = (await c.db.query<{ id: string }>(`select id from run_waits where run_id = $1 and status = 'open'`, [runId])).rows[0]!.id;

    // The first part of runs.cancel, in one transaction: the run record, the open wait and the
    // notification. The cancel of the DBOS workflow does not come yet, as if its instance
    // stopped before the call.
    await c.db.query('begin');
    await c.db.query(
      `update runs set status = 'cancelled', cancel_reason = 'user', finished_at = now(), purge_after = now() + interval '30 days'
        where id = $1 and status = 'waiting'`,
      [runId],
    );
    await c.db.query(`update run_waits set status = 'cancelled' where run_id = $1 and status = 'open'`, [runId]);
    await c.db.query(`select pg_notify('zelkova_runs_changed', $1)`, [`${runId}:cancelled`]);
    await c.db.query('commit');

    // A late message wakes the run. The run reads its cancelled wait, and the wrapper ends.
    const client = await DBOSClient.create({ systemDatabaseUrl: c.url });
    try {
      await client.send(runId, null, `wait:${waitId}`);
    } finally {
      await client.destroy();
    }
    await expect.poll(async () => (await run(c, runId)).dbosStatus, poll).not.toBe('PENDING');
    expect(await run(c, runId)).toMatchObject({ status: 'cancelled', cancelReason: 'user', dbosStatus: 'CANCELLED' });
    expect((await calls(c, runId)).filter((line) => line.startsWith('save-report'))).toEqual([]);
  }, 180_000);
});
