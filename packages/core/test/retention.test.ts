import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIdGenerator, systemClock } from '../src/contracts/index.js';
import type { Clock, RequestId } from '../src/contracts/index.js';
import { RUNS_RETENTION, runtimeContribution } from '../src/runtime/index.js';
import { envMasterKeyProvider } from '../src/store/index.js';
import type { StoreContribution } from '../src/store/index.js';

import { Zelkova, loadConfig, migrateApplication, moduleContributions } from '../src/index.js';
import type { CreateOptions, StartedApplication } from '../src/index.js';
import { AppModule, BASE_CONFIG, configFile, newDatabase, newProject, testOptions } from './support/app.js';
import type { Database, Project, TestEngine } from './support/app.js';

const ids = createIdGenerator(systemClock);
const DATABASE_URL = 'postgres://zelkova@db.internal/zelkova';

// PGlite starts in the hook, which takes several seconds on a busy machine.
const HOOK_TIMEOUT_MS = 30_000;

let db: Database;
let made: Project | undefined;
let app: StartedApplication | undefined;

beforeEach(async () => {
  db = await newDatabase();
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  await app?.stop();
  app = undefined;
  await made?.remove();
  made = undefined;
  await db.close();
}, HOOK_TIMEOUT_MS);

function runsTarget(contributions: StoreContribution[]) {
  const runtime = contributions.find((contribution) => contribution.module === runtimeContribution.module);
  return runtime?.retention?.find((target) => target.table === 'runs');
}

/** A clock that is `offset.ms` ahead of the system time. Its timers are the system timers. */
function aheadClock(offset: { ms: number }): Clock {
  return { ...systemClock, now: () => new Date(Date.now() + offset.ms) };
}

describe('the runtime contribution of the application', () => {
  it('gives the runs target the DBOS hook when the instance uses the DBOS executor', () => {
    const target = runsTarget(moduleContributions({ databaseUrl: DATABASE_URL }));
    expect(target?.beforeDelete).toBeTypeOf('function');
    // `zelkova migrate` runs the DBOS upgrade hook for the DBOS executor.
    const runtime = moduleContributions({ databaseUrl: DATABASE_URL }).find((c) => c.module === runtimeContribution.module);
    expect(runtime?.upgrade).not.toBe(runtimeContribution.upgrade);
  });

  it('gives the runs target no hook when the instance has no database URL', () => {
    expect(runsTarget(moduleContributions({ databaseUrl: null }))).toEqual(RUNS_RETENTION);
  });

  it('gives the runs target no DBOS hook with a custom executor, also with a database URL', () => {
    const contributions = moduleContributions({ databaseUrl: DATABASE_URL, customExecutor: {} });
    expect(runsTarget(contributions)).toEqual(RUNS_RETENTION);
    expect(contributions).toContain(runtimeContribution);
  });

  it('gives the runs target the hook of the custom executor', () => {
    const beforeDeleteRuns = vi.fn(() => Promise.resolve());
    const target = runsTarget(moduleContributions({ databaseUrl: DATABASE_URL, customExecutor: { beforeDeleteRuns } }));
    expect(target).toEqual({ ...RUNS_RETENTION, beforeDelete: beforeDeleteRuns });
  });
});

describe('run retention with a custom executor', () => {
  it('deletes an expired run when the application has a database URL and a custom executor', async () => {
    made = await newProject({
      'zelkova.config.ts': configFile({
        ...BASE_CONFIG,
        runtime: { defaultRetention: '1m' },
        store: { retention: { interval: '20ms' } },
      }),
    });
    // The application reads the database URL and the master key from the environment.
    // The connection stays the embedded PostgreSQL.
    const key = randomBytes(32);
    const env = { ZELKOVA_DATABASE_URL: DATABASE_URL, ZELKOVA_MASTER_KEY: key.toString('base64') };
    const config = await loadConfig({ cwd: made.dir, env });
    await migrateApplication({
      config,
      access: { connection: db.connection, masterKeyProvider: envMasterKeyProvider(key), databaseUrl: null },
      contributions: moduleContributions({ databaseUrl: null }),
      env: {},
      out: () => {},
    });

    const offset = { ms: 0 };
    const engine: TestEngine = { memory: null, maxRunning: null };
    const options: CreateOptions = { ...testOptions(db, made.dir, env, engine), clock: aheadClock(offset), instanceLockClock: systemClock };
    // Without a master key provider, the application reads the environment, so it keeps the URL.
    delete options.masterKeyProvider;
    app = await Zelkova.create(AppModule, options);
    await app.start();
    const modules = app.modules()!;

    const alice = ids('acc');
    await db.pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
      [alice],
    );
    await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
    const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
    const { run } = await modules.access.scope(() =>
      modules.runtime.router.submit({
        requestId: ids('req') as RequestId,
        receivedAt: new Date().toISOString(),
        trigger: 'api',
        caller,
        workflow: 'monthly-sales-report',
        input: { month: '2026-11' },
      }),
    );
    await engine.memory!.idle();
    expect((await modules.runtime.records.read(run.id))?.status).toBe('succeeded');

    // The run passes its retention time. The next run of the job deletes it.
    offset.ms = 2 * 60_000;
    await vi.waitFor(async () => expect(await modules.runtime.records.read(run.id)).toBeUndefined(), { timeout: 10_000, interval: 50 });
  });
});
