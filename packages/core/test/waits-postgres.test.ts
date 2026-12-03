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
import type { RunView } from '../src/contracts/index.js';
import { SERVER_URL, checkServer, exited, parseLine } from './support/postgres.js';

// The test of issue #275 on a real PostgreSQL server with the real DBOS. A run waits in
// `ctx.waitForInput`, and `runs.answer` wakes it with `DBOS.send`. A second case runs
// the upgrade cancel of `zelkova migrate` (#227) through `DBOSClient`. A third case
// runs the tool loop of a model call (#339) through an approval wait and a restart.
//
// The test runs only when ZELKOVA_TEST_POSTGRES_URL names a server on this computer.
// Never give it a cloud database. The test creates its own database on the server, and
// it drops that database at the end. The user of the URL needs the CREATEDB right.
// Run `pnpm build` first, because each instance runs the build in a child process.
//
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     pnpm vitest run packages/core/test/waits-postgres.test.ts

const INSTANCE_SCRIPT = fileURLToPath(new URL('./support/postgres-wait-instance.mjs', import.meta.url));

const children: ChildProcess[] = [];
let admin: pg.Client;
let dir: string;
const databases: string[] = [];

/** One line of the standard output of an instance. DBOS also writes plain-text lines there. */
interface Line {
  ready?: boolean;
  reply?: number;
  runId?: string;
  view?: RunView;
  error?: { code?: string; message: string };
}

/** A started instance. `send` writes one command to its standard input, and resolves with the reply. */
interface Instance {
  child: ChildProcess;
  send(command: Record<string, unknown>): Promise<Line>;
  stop(): Promise<number | null>;
}

function spawnInstance(mode: 'migrate' | 'start', env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, [INSTANCE_SCRIPT, mode], {
    cwd: dir,
    env: { PATH: process.env['PATH'] ?? '', ...env },
    stdio: [mode === 'start' ? 'pipe' : 'ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  return child;
}

/** Starts an instance, and resolves when it prints `{"ready":true}`. */
function start(env: Record<string, string>): Promise<Instance> {
  const child = spawnInstance('start', env);
  const waiters = new Map<number, (line: Line) => void>();
  let next = 1;
  let rest = '';
  return new Promise((resolve, reject) => {
    const instance: Instance = {
      child,
      send(command) {
        const id = next++;
        return new Promise((done) => {
          waiters.set(id, done);
          child.stdin!.write(`${JSON.stringify({ ...command, id })}\n`);
        });
      },
      async stop() {
        child.kill('SIGTERM');
        return exited(child);
      },
    };
    child.stdout!.on('data', (chunk: Buffer) => {
      const parts = (rest + chunk.toString('utf8')).split('\n');
      rest = parts.pop() ?? '';
      for (const line of parts.map((part) => parseLine<Line>(part))) {
        if (line?.ready === true) resolve(instance);
        if (typeof line?.reply === 'number') {
          waiters.get(line.reply)?.(line);
          waiters.delete(line.reply);
        }
      }
    });
    child.once('exit', (code) => reject(new Error(`The instance exited with the code ${code} before it was ready.`)));
  });
}

describe.skipIf(SERVER_URL === undefined)('waits on a real PostgreSQL server', () => {
  const masterKey = randomBytes(32).toString('base64');

  beforeAll(async () => {
    checkServer();
    admin = new pg.Client({ connectionString: SERVER_URL });
    await admin.connect();
    dir = await mkdtemp(join(tmpdir(), 'zelkova-pg-'));
  }, 60_000);

  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(exited));
    if (admin !== undefined) {
      for (const database of databases) await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
    }
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  /**
   * Creates a new database, migrates it, and adds the account Alice with the role
   * `analyst`. Each case gets its own database, so the cases do not share runs.
   */
  async function setUp(): Promise<{ db: pg.Client; base: Record<string, string>; alice: string }> {
    const database = `zelkova_test_${randomBytes(6).toString('hex')}`;
    databases.push(database);
    await admin.query(`create database ${database}`);
    const url = new URL(SERVER_URL!);
    url.pathname = `/${database}`;
    const base = { ZELKOVA_DATABASE_URL: url.toString(), ZELKOVA_MASTER_KEY: masterKey };
    expect(await exited(spawnInstance('migrate', base))).toBe(0);

    const db = new pg.Client({ connectionString: base.ZELKOVA_DATABASE_URL });
    await db.connect();
    const alice = createIdGenerator(systemClock)('acc');
    await db.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
      [alice],
    );
    await db.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
    return { db, base, alice };
  }

  const runStatus = async (db: pg.Client, runId: string): Promise<string | undefined> =>
    (await db.query<{ status: string }>('select status from runs where id = $1', [runId])).rows[0]?.status;
  const dbosStatus = async (db: pg.Client, runId: string): Promise<string | undefined> =>
    (await db.query<{ status: string }>('select status from dbos.workflow_status where workflow_uuid = $1', [runId])).rows[0]?.status;
  const poll = { timeout: 60_000, interval: 250 };

  async function submit(instance: Instance, alice: string, workflow: string): Promise<string> {
    const line = await instance.send({ op: 'submit', account: alice, workflow });
    expect(line.error).toBeUndefined();
    return line.runId!;
  }

  async function view(instance: Instance, alice: string, runId: string): Promise<RunView> {
    const line = await instance.send({ op: 'get', account: alice, runId });
    expect(line.error).toBeUndefined();
    return line.view!;
  }

  /** Waits until the run waits, and returns the ID of its open wait. */
  async function waitingAt(instance: Instance, db: pg.Client, alice: string, runId: string): Promise<string> {
    await expect.poll(() => runStatus(db, runId), poll).toBe('waiting');
    return (await view(instance, alice, runId)).wait!.id;
  }

  it('a waiting run stays PENDING, holds its place in runtime.maxRunning, and succeeds after runs.answer', async () => {
    const { db, base, alice } = await setUp();
    try {
      const a = await start({ ...base, ZELKOVA_INSTANCE_ID: 'instance-a' });
      const first = await submit(a, alice, 'approve');
      const waitId = await waitingAt(a, db, alice, first);
      expect(await dbosStatus(db, first)).toBe('PENDING');
      const open = await db.query<{ status: string }>('select status from run_waits where id = $1', [waitId]);
      expect(open.rows[0]?.status).toBe('open');

      // runtime.maxRunning is 1. The waiting run holds the place, so a run of a different
      // queue leaves its queue in DBOS, but it does not start in Zelkova.
      const second = await submit(a, alice, 'quick');
      await expect.poll(() => dbosStatus(db, second), poll).toBe('PENDING');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(await runStatus(db, second)).toBe('queued');
      expect(await runStatus(db, first)).toBe('waiting');

      // The answer wakes the run through DBOS.send. The run then gives back its place.
      const answered = await a.send({ op: 'answer', account: alice, runId: first, waitId, value: { ok: true } });
      expect(answered.error).toBeUndefined();
      await expect.poll(() => runStatus(db, first), poll).toBe('succeeded');
      expect((await view(a, alice, first)).result).toEqual({ sent: true });
      await expect.poll(() => dbosStatus(db, first), poll).toBe('SUCCESS');
      await expect.poll(() => runStatus(db, second), poll).toBe('succeeded');
      expect((await view(a, alice, second)).result).toBe('done');

      expect(await a.stop()).toBe(0);
    } finally {
      await db.end();
    }
  }, 180_000);

  it('a run that waits when its process stops resumes after a restart and an answer', async () => {
    const { db, base, alice } = await setUp();
    try {
      const env = { ...base, ZELKOVA_INSTANCE_ID: 'instance-a' };
      const a = await start(env);
      const runId = await submit(a, alice, 'approve');
      const waitId = await waitingAt(a, db, alice, runId);

      // SIGTERM stops the process during the wait. The run and its workflow stay unfinished.
      expect(await a.stop()).toBe(0);
      expect(await runStatus(db, runId)).toBe('waiting');
      expect(await dbosStatus(db, runId)).toBe('PENDING');

      // The same instance starts again. DBOS recovers the workflow, which waits again.
      const again = await start(env);
      expect((await view(again, alice, runId)).wait?.id).toBe(waitId);
      const answered = await again.send({ op: 'answer', account: alice, runId, waitId, value: { ok: false } });
      expect(answered.error).toBeUndefined();
      await expect.poll(() => runStatus(db, runId), poll).toBe('succeeded');
      expect((await view(again, alice, runId)).result).toEqual({ sent: false });
      await expect.poll(() => dbosStatus(db, runId), poll).toBe('SUCCESS');

      expect(await again.stop()).toBe(0);
    } finally {
      await db.end();
    }
  }, 180_000);

  it('a model call that waits for the approval of an action tool replays its saved turn after a restart', async () => {
    const { db, base, alice } = await setUp();
    try {
      const env = { ...base, ZELKOVA_INSTANCE_ID: 'instance-a' };
      const a = await start(env);
      const runId = await submit(a, alice, 'bill');
      const waitId = await waitingAt(a, db, alice, runId);
      expect((await view(a, alice, runId)).wait?.name).toBe('bill/tool-1-1/approval');

      // SIGTERM stops the process during the approval wait.
      expect(await a.stop()).toBe(0);
      const again = await start(env);
      const answered = await again.send({ op: 'answer', account: alice, runId, waitId, value: { approve: true } });
      expect(answered.error).toBeUndefined();
      await expect.poll(() => runStatus(db, runId), poll).toBe('succeeded');

      // The new process asked the model only for turn 2. Turn 1, with its vendor part, came from the saved sub-step.
      const result = (await view(again, alice, runId)).result as { text: string; turns: number };
      expect(result.turns).toBe(2);
      expect(JSON.parse(result.text)).toEqual({
        modelCalls: 1,
        kept: true,
        result: { type: 'tool_result', callId: 'call_1', content: '{"sent":true,"amount":120}', isError: false },
      });
      expect(await again.stop()).toBe(0);
      const logs = await db.query<{ meta: Record<string, unknown> }>(`select meta from logs where run_id = $1 and kind = 'tool.call'`, [runId]);
      expect(logs.rows.map((row) => row.meta.approver)).toEqual([alice]);
    } finally {
      await db.end();
    }
  }, 180_000);

  it('zelkova migrate with version 2 cancels a waiting run of version 1 and its DBOS workflow', async () => {
    const { db, base, alice } = await setUp();
    try {
      const a = await start({ ...base, ZELKOVA_INSTANCE_ID: 'instance-a', WORKFLOW_VERSION: '1' });
      const runId = await submit(a, alice, 'approve');
      const waitId = await waitingAt(a, db, alice, runId);
      expect(await dbosStatus(db, runId)).toBe('PENDING');

      // The new code has `approve` version 2. DBOS does not launch at migrate, so the
      // upgrade hook cancels the workflow through a DBOSClient.
      expect(await exited(spawnInstance('migrate', { ...base, WORKFLOW_VERSION: '2', UPGRADE: '1' }))).toBe(0);

      const run = await db.query<{ status: string; cancel_reason: string | null }>('select status, cancel_reason from runs where id = $1', [runId]);
      expect(run.rows[0]).toEqual({ status: 'cancelled', cancel_reason: 'upgrade' });
      expect(await dbosStatus(db, runId)).toBe('CANCELLED');
      const wait = await db.query<{ status: string }>('select status from run_waits where id = $1', [waitId]);
      expect(wait.rows[0]?.status).toBe('cancelled');

      expect(await a.stop()).toBe(0);
      // The old instance stopped after the cancel. The run and its workflow stay cancelled.
      expect(await runStatus(db, runId)).toBe('cancelled');
      expect(await dbosStatus(db, runId)).toBe('CANCELLED');
    } finally {
      await db.end();
    }
  }, 180_000);
});
