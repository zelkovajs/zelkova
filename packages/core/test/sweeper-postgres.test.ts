import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createIdGenerator, systemClock } from '../src/contracts/index.js';
import { SERVER_URL, checkServer, exited, parseLine } from './support/postgres.js';

// The test of issue #174 on a real PostgreSQL server with the real DBOS. Instance A starts
// a run and stops during a step. Instance B, with a different ID, finishes the run. The
// test of issue #613 records a run that its instance never enqueues. Two other instances
// then run sweeper task 2, and the run executes once.
//
// The test runs only when ZELKOVA_TEST_POSTGRES_URL names a server on this computer.
// Never give it a cloud database. The test creates its own database on the server, and
// it drops that database at the end. The user of the URL needs the CREATEDB right.
// Run `pnpm build` first, because each instance runs the build in a child process.
//
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     pnpm vitest run packages/core/test/sweeper-postgres.test.ts

const INSTANCE_SCRIPT = fileURLToPath(new URL('./support/postgres-instance.mjs', import.meta.url));

const children: ChildProcess[] = [];
let admin: pg.Client;
let databaseUrl: string;
let database: string;
let dir: string;

/** Starts the instance script with the argument `mode`. Each line of its standard output goes into `lines`. */
function instance(mode: 'migrate' | 'start', env: Record<string, string>, lines: string[] = []): ChildProcess {
  const child = spawn(process.execPath, [INSTANCE_SCRIPT, mode], {
    cwd: dir,
    env: { PATH: process.env['PATH'] ?? '', ZELKOVA_DATABASE_URL: databaseUrl, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let rest = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    const text = rest + chunk.toString('utf8');
    const parts = text.split('\n');
    rest = parts.pop() ?? '';
    lines.push(...parts);
  });
  children.push(child);
  return child;
}

describe.skipIf(SERVER_URL === undefined)('recovery on a real PostgreSQL server', () => {
  const masterKey = randomBytes(32).toString('base64');

  beforeAll(async () => {
    checkServer();
    database = `zelkova_test_${randomBytes(6).toString('hex')}`;
    admin = new pg.Client({ connectionString: SERVER_URL });
    await admin.connect();
    await admin.query(`create database ${database}`);
    const url = new URL(SERVER_URL!);
    url.pathname = `/${database}`;
    databaseUrl = url.toString();
    dir = await mkdtemp(join(tmpdir(), 'zelkova-pg-'));
  }, 60_000);

  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(exited));
    if (admin !== undefined) {
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
    }
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('done 4: finishes on instance B a run whose instance A stopped during a step', async () => {
    const callsFile = join(dir, 'calls');
    const base = { ZELKOVA_MASTER_KEY: masterKey, CALLS_FILE: callsFile };
    expect(await exited(instance('migrate', base))).toBe(0);

    const db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    try {
      const ids = createIdGenerator(systemClock);
      const alice = ids('acc');
      await db.query(
        `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
        [alice],
      );
      await db.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);

      // Instance A starts the run. The run stops in step `b`.
      const linesA: string[] = [];
      const a = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-a', BLOCK_STEP_B: '1', RUN_ACCOUNT: alice }, linesA);
      const calls = async (): Promise<string[]> => (existsSync(callsFile) ? (await readFile(callsFile, 'utf8')).trim().split('\n') : []);
      await expect.poll(calls, { timeout: 60_000, interval: 200 }).toEqual(['a instance-a', 'b instance-a']);
      const runId = linesA.map((line) => parseLine<{ runId: string }>(line)).find((line) => line?.runId !== undefined)?.runId;
      expect(runId).toBeDefined();

      // SIGTERM stops instance A during step `b`. After runtime.shutdownGrace, A sets stopped_at.
      a.kill('SIGTERM');
      expect(await exited(a)).toBe(0);
      const stopped = await db.query<{ stopped_at: Date | null }>(`select stopped_at from instances where id = 'instance-a'`);
      expect(stopped.rows[0]?.stopped_at).not.toBeNull();
      expect((await db.query<{ status: string }>('select status from runs where id = $1', [runId])).rows[0]?.status).toBe('running');

      // Instance B has a different ID. Its sweeper recovers the run, and B finishes it.
      const b = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-b' });
      await expect
        .poll(async () => (await db.query<{ status: string }>('select status from runs where id = $1', [runId])).rows[0]?.status, {
          timeout: 60_000,
          interval: 500,
        })
        .toBe('succeeded');
      // Step `a` ran once. Step `b` ran again on B, because it did not end on A.
      expect(await calls()).toEqual(['a instance-a', 'b instance-a', 'b instance-b', 'c instance-b']);
      const recovered = await db.query<{ recovered_at: Date | null }>(`select recovered_at from instances where id = 'instance-a'`);
      expect(recovered.rows[0]?.recovered_at).not.toBeNull();

      b.kill('SIGTERM');
      expect(await exited(b)).toBe(0);
    } finally {
      await db.end();
    }
  }, 180_000);

  it('test 23: two instances enqueue once a run that its instance recorded but never enqueued', async () => {
    const callsFile = join(dir, 'calls-23');
    const base = { ZELKOVA_MASTER_KEY: masterKey, CALLS_FILE: callsFile };
    expect(await exited(instance('migrate', base))).toBe(0);

    const db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    try {
      const alice = createIdGenerator(systemClock)('acc');
      await db.query(
        `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', $2, 'active', 'member')`,
        [alice, `${alice}@example.com`],
      );
      await db.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
      const status = async (id: string): Promise<string | undefined> =>
        (await db.query<{ status: string }>('select status from runs where id = $1', [id])).rows[0]?.status;

      // Instance C records the run, and its enqueue fails. Then C stops.
      const linesC: string[] = [];
      const c = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-c', NO_ENQUEUE: '1', RUN_ACCOUNT: alice }, linesC);
      await expect
        .poll(() => linesC.map((line) => parseLine<{ runId: string }>(line)).find((line) => line?.runId !== undefined)?.runId, {
          timeout: 60_000,
          interval: 200,
        })
        .toBeDefined();
      const runId = linesC.map((line) => parseLine<{ runId: string }>(line)).find((line) => line?.runId !== undefined)!.runId!;
      c.kill('SIGTERM');
      expect(await exited(c)).toBe(0);
      expect(await status(runId)).toBe('queued');
      const engine = await db.query('select 1 from dbos.workflow_status where workflow_uuid = $1', [runId]);
      expect(engine.rowCount).toBe(0);

      // The run is older than 30 seconds. The sweepers of D and E run each second.
      await db.query(`update runs set created_at = now() - interval '31 seconds' where id = $1`, [runId]);
      const d = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-d' });
      const e = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-e' });
      await expect.poll(() => status(runId), { timeout: 60_000, interval: 500 }).toBe('succeeded');
      // Each step ran once, on D or on E.
      const calls = (await readFile(callsFile, 'utf8')).trim().split('\n');
      expect(calls.map((line) => line.split(' ')[0])).toEqual(['a', 'b', 'c']);

      d.kill('SIGTERM');
      e.kill('SIGTERM');
      expect(await exited(d)).toBe(0);
      expect(await exited(e)).toBe(0);
    } finally {
      await db.end();
    }
  }, 180_000);
});
