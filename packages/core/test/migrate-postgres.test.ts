import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { advisoryLockKey } from '../src/store/locks.js';
import { MIGRATE_LOCK } from '../src/store/migrations.js';
import { SERVER_URL, checkServer, exited, parseLine } from './support/postgres.js';

// The test of the system store (#646) for two migrate commands, on a real PostgreSQL
// server with the real DBOS. Two `zelkova migrate` commands run at the same time on an empty database. The
// first runs `DBOS.migrate`, and its `CREATE INDEX CONCURRENTLY` waits for each open
// transaction. So the second command must wait for the lock with no open transaction.
// Decision 0011, step 5, states the deadlock that the old wait caused.
//
// The test runs only when ZELKOVA_TEST_POSTGRES_URL names a server on this computer.
// Never give it a cloud database. The test creates its own database on the server, and
// it drops that database at the end. The user of the URL needs the CREATEDB right.
// Run `pnpm build` first, because each command runs the build in a child process.
//
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     pnpm vitest run packages/core/test/migrate-postgres.test.ts

const INSTANCE_SCRIPT = fileURLToPath(new URL('./support/postgres-instance.mjs', import.meta.url));

/** One line that the instance script prints with `migrate`. */
interface Line {
  lockWait?: boolean;
  applied?: number;
}

/** A `migrate` command in a child process. */
interface Command {
  child: ChildProcess;
  /** Resolves when the command prints that it waits for the lock. */
  waits: Promise<void>;
  /** Resolves with the count of the migrations that the command applied, after its output ends. */
  applied: Promise<number | undefined>;
}

const children: ChildProcess[] = [];
let admin: pg.Client;
let databaseUrl: string;
let database: string;
let dir: string;

function migrateCommand(env: Record<string, string>): Command {
  const child = spawn(process.execPath, [INSTANCE_SCRIPT, 'migrate'], {
    cwd: dir,
    env: { PATH: process.env['PATH'] ?? '', ZELKOVA_DATABASE_URL: databaseUrl, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  let waited!: () => void;
  const waits = new Promise<void>((resolve) => {
    waited = resolve;
  });
  let count: number | undefined;
  let rest = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    const parts = (rest + chunk.toString('utf8')).split('\n');
    rest = parts.pop() ?? '';
    for (const line of parts.map((part) => parseLine<Line>(part))) {
      if (line?.lockWait === true) waited();
      if (typeof line?.applied === 'number') count = line.applied;
    }
  });
  // `exit` can come before the last line of standard output. `close` comes after it.
  const applied = new Promise<number | undefined>((resolve) => child.once('close', () => resolve(count)));
  return { child, waits, applied };
}

describe.skipIf(SERVER_URL === undefined)('zelkova migrate on a real PostgreSQL server', () => {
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

  it('two migrate commands on an empty database both end with exit code 0', async () => {
    // The test holds the lock until both commands wait for it. So both commands then
    // try the lock together, and one of them waits while the other runs `DBOS.migrate`.
    const holder = new pg.Client({ connectionString: databaseUrl });
    await holder.connect();
    const key = advisoryLockKey(MIGRATE_LOCK);
    await holder.query('select pg_advisory_lock($1::bigint)', [key]);
    const commands = [migrateCommand({ ZELKOVA_MASTER_KEY: masterKey }), migrateCommand({ ZELKOVA_MASTER_KEY: masterKey })];
    try {
      await Promise.all(commands.map((command) => command.waits));
    } finally {
      await holder.query('select pg_advisory_unlock($1::bigint)', [key]);
      await holder.end();
    }

    expect(await Promise.all(commands.map((command) => exited(command.child)))).toEqual([0, 0]);

    const db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    try {
      const rows = await db.query<{ total: string; distinct: string }>(
        'select count(*) as total, count(distinct id) as distinct from schema_migrations',
      );
      const applied = await Promise.all(commands.map((command) => command.applied));
      expect(Number(rows.rows[0]!.total)).toBeGreaterThan(0);
      expect(Number(rows.rows[0]!.distinct)).toBe(Number(rows.rows[0]!.total));
      // Each migration is applied exactly once: by one of the two commands.
      expect((applied[0] ?? 0) + (applied[1] ?? 0)).toBe(Number(rows.rows[0]!.total));
      const dbos = await db.query<{ exists: boolean }>("select to_regclass('dbos.workflow_status') is not null as exists");
      expect(dbos.rows[0]!.exists).toBe(true);
    } finally {
      await db.end();
    }
  }, 120_000);
});
