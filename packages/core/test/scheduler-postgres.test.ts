import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createIdGenerator, systemClock } from '../src/contracts/index.js';
import { SERVER_URL, checkServer, exited, parseLine } from './support/postgres.js';

// The test of issue #320 on a real PostgreSQL server with the real DBOS: two instances
// tick on one schedule that fires each minute, and each due time starts exactly one run.
// SPECS.md, section "Scheduled tasks", acceptance test 1, with two instances.
//
// The test runs only when ZELKOVA_TEST_POSTGRES_URL names a server on this computer.
// Never give it a cloud database. The test creates its own database on the server, and
// it drops that database at the end. The user of the URL needs the CREATEDB right.
// Run `pnpm build` first, because each instance runs the build in a child process.
//
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     pnpm vitest run packages/core/test/scheduler-postgres.test.ts

const INSTANCE_SCRIPT = fileURLToPath(new URL('./support/postgres-scheduler-instance.mjs', import.meta.url));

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

describe.skipIf(SERVER_URL === undefined)('the scheduler on a real PostgreSQL server', () => {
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

  it('starts exactly one run for each due time while two instances tick', async () => {
    const base = { ZELKOVA_MASTER_KEY: masterKey };
    expect(await exited(instance('migrate', base))).toBe(0);

    const db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    try {
      const ids = createIdGenerator(systemClock);
      const owner = ids('acc');
      const service = ids('acc');
      await db.query(
        `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'owner')`,
        [owner],
      );
      await db.query(
        `insert into accounts (id, kind, display_name, service_name, status, system_role) values ($1, 'service', 'Reporter', 'reporter', 'active', 'member')`,
        [service],
      );
      await db.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $2)`, [service, owner]);

      const lines: string[] = [];
      const a = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-a', CREATE_AS: owner, RUN_AS: service }, lines);
      const b = instance('start', { ...base, ZELKOVA_INSTANCE_ID: 'instance-b' });
      await expect
        .poll(() => lines.map((line) => parseLine<{ scheduleId: string }>(line)).find((line) => line?.scheduleId !== undefined), { timeout: 60_000, interval: 200 })
        .toBeDefined();

      // Two due times pass, so both instances tick on each of them.
      const started = async (): Promise<number> =>
        (await db.query<{ n: number }>(`select count(*)::int as n from schedule_firings where outcome = 'started' and run_id is not null`)).rows[0]!.n;
      await expect.poll(started, { timeout: 150_000, interval: 1_000 }).toBeGreaterThanOrEqual(2);

      // A stop waits for the current tick, so each firing has its run ID after the stop.
      a.kill('SIGTERM');
      b.kill('SIGTERM');
      expect(await exited(a)).toBe(0);
      expect(await exited(b)).toBe(0);
      const firings = await db.query<{ due_at: Date; run_id: string }>(`select due_at, run_id from schedule_firings order by due_at`);
      const runs = await db.query<{ id: string; trigger: string; caller_account_id: string }>(`select id, trigger, caller_account_id from runs order by id`);
      expect(firings.rows.every((row) => row.run_id !== null)).toBe(true);
      expect(runs.rows).toHaveLength(firings.rows.length);
      expect(new Set(firings.rows.map((row) => row.run_id))).toEqual(new Set(runs.rows.map((row) => row.id)));
      expect(runs.rows.every((row) => row.trigger === 'schedule' && row.caller_account_id === service)).toBe(true);

    } finally {
      await db.end();
    }
  }, 240_000);
});
