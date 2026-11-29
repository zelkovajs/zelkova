import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import type { Clock, Timer } from '../../src/contracts/index.js';

import { RETENTION_LOCK, runRetention, startRetentionJob, tryHoldAdvisoryLock } from '../../src/store/index.js';
import type { OpenSystemStore, RetentionResult, RetentionTarget, StoreContribution } from '../../src/store/index.js';
import { fakeLoggerContribution, newHarness, openMigrated } from './support/harness.js';

type BeforeDelete = NonNullable<RetentionTarget['beforeDelete']>;

// The `runs` target of the runtime arrives with issue #39. These tests use a test
// table of runs and a child table of waits that goes by `on delete cascade`, as the
// waits of a real run do.
const testRunsMigration = {
  id: '202611270100_testruns_init',
  sql: [
    'create table test_runs (id text primary key, purge_after timestamptz)',
    'create table test_waits (id serial primary key, run_id text not null references test_runs (id) on delete cascade)',
    'create table test_tokens (token text primary key, purge_after timestamptz)',
  ],
};

/** A contribution with a retention target for `test_runs`, and the given hook. */
function runsContribution(beforeDelete?: BeforeDelete): StoreContribution {
  const target: RetentionTarget = { table: 'test_runs', column: 'purge_after', ...(beforeDelete ? { beforeDelete } : {}) };
  return { module: 'testruns', migrations: [testRunsMigration], retention: [target] };
}

const EXPIRED = '2026-01-01T00:00:00.000Z';
const LATER = '2027-01-01T00:00:00.000Z';

/** Adds `count` runs with the given purge time, each with one wait. */
async function addRuns(store: OpenSystemStore, prefix: string, count: number, purgeAfter: string | null): Promise<void> {
  await sql`
    insert into test_runs (id, purge_after)
    select ${prefix} || n, ${purgeAfter}::timestamptz from generate_series(1, ${count}::int) as n
  `.execute(store.db);
  await sql`
    insert into test_waits (run_id)
    select ${prefix} || n from generate_series(1, ${count}::int) as n
  `.execute(store.db);
}

async function countOf(store: OpenSystemStore, table: 'test_runs' | 'test_waits' | 'test_tokens'): Promise<number> {
  const { rows } = await sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(store.db);
  return rows[0]!.n;
}

/** A `Clock` that moves only when a test calls `advance`. */
function manualClock(start = new Date('2026-11-27T00:00:00.000Z')): Clock & { advance(ms: number): void } {
  let now = start.getTime();
  const timers = new Set<{ due: number; callback: () => void }>();
  return {
    now: () => new Date(now),
    setTimeout(callback, ms): Timer {
      const timer = { due: now + ms, callback };
      timers.add(timer);
      return { cancel: () => timers.delete(timer) };
    },
    sleep: () => Promise.resolve(),
    advance(ms) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.due <= now) {
          timers.delete(timer);
          timer.callback();
        }
      }
    },
  };
}

const opened: OpenSystemStore[] = [];
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close();
});

async function openWith(...contributions: StoreContribution[]): Promise<OpenSystemStore> {
  const harness = await newHarness([fakeLoggerContribution, ...contributions]);
  const store = await openMigrated(harness);
  opened.push(store);
  return store;
}

describe('retention job', () => {
  it('acceptance 10: deletes 2,500 expired runs in three batches, and their waits go by cascade', async () => {
    const batches: number[] = [];
    const contribution = runsContribution(async (ids) => {
      batches.push(ids.length);
    });
    const store = await openWith(contribution);
    await addRuns(store, 'old', 2500, EXPIRED);
    await addRuns(store, 'new', 10, LATER);
    await addRuns(store, 'open', 5, null);

    const result = await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000 });

    expect(result).toEqual({
      ran: true,
      targets: [{ module: 'testruns', table: 'test_runs', batches: 3, deleted: 2500, end: 'done' }],
    });
    expect(batches).toEqual([1000, 1000, 500]);
    expect(await countOf(store, 'test_runs')).toBe(15);
    expect(await countOf(store, 'test_waits')).toBe(15);
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from test_waits where run_id like 'old%'`.execute(store.db);
    expect(rows[0]!.n).toBe(0);
  });

  it('keeps the committed batches of an interrupted run, and the next run continues', async () => {
    const controller = new AbortController();
    let calls = 0;
    const contribution = runsContribution(async () => {
      calls += 1;
      // The job stops in the second batch. It finishes that batch and starts no third one.
      if (calls === 2) controller.abort();
    });
    const store = await openWith(contribution);
    await addRuns(store, 'old', 2500, EXPIRED);

    const first = await runRetention({
      db: store.db,
      contributions: [contribution],
      batchSize: 1000,
      maxRuntimeMs: 300_000,
      signal: controller.signal,
    });
    expect(first.targets).toEqual([{ module: 'testruns', table: 'test_runs', batches: 2, deleted: 2000, end: 'stopped' }]);
    expect(await countOf(store, 'test_runs')).toBe(500);

    const second = await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000 });
    expect(second.targets).toEqual([{ module: 'testruns', table: 'test_runs', batches: 1, deleted: 500, end: 'done' }]);
    expect(await countOf(store, 'test_runs')).toBe(0);
    expect(await countOf(store, 'test_waits')).toBe(0);
  });

  it('keeps the batch of a failed hook for the next run, and writes a warning', async () => {
    let calls = 0;
    const contribution = runsContribution(async () => {
      calls += 1;
      if (calls === 2) throw new Error('DBOS is not reachable');
    });
    const harness = await newHarness([fakeLoggerContribution, contribution]);
    const store = await openMigrated(harness);
    opened.push(store);
    await addRuns(store, 'old', 2500, EXPIRED);

    const out = (line: string): void => {
      harness.lines.push(line);
    };
    const first = await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000, out });
    expect(first.targets[0]).toMatchObject({ batches: 1, deleted: 1000, end: 'hook_failed' });
    expect(await countOf(store, 'test_runs')).toBe(1500);
    expect(harness.lines.some((line) => line.includes('DBOS is not reachable') && line.includes('test_runs'))).toBe(true);

    const second = await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000, out });
    expect(second.targets[0]).toMatchObject({ batches: 2, deleted: 1500, end: 'done' });
    expect(await countOf(store, 'test_runs')).toBe(0);
  });

  it('gives the hook the database and the time of the batch', async () => {
    const clock = manualClock();
    const seen: { ids: string[]; now: string; waits: number }[] = [];
    const contribution = runsContribution(async (ids, { db, now }) => {
      const { rows } = await sql<{ n: number }>`select count(*)::int as n from test_waits where run_id in (${sql.join(ids)})`.execute(db);
      seen.push({ ids, now: now.toISOString(), waits: rows[0]!.n });
    });
    const store = await openWith(contribution);
    await addRuns(store, 'old', 2, EXPIRED);

    await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000, clock });

    expect(seen).toEqual([{ ids: ['old1', 'old2'], now: clock.now().toISOString(), waits: 2 }]);
  });

  it('stops after store.retention.maxRuntime, and leaves the other targets for the next run', async () => {
    const clock = manualClock();
    const contribution = runsContribution(async () => {
      clock.advance(3 * 60_000);
    });
    const tokens: StoreContribution = {
      module: 'testtokens',
      migrations: [],
      retention: [{ table: 'test_tokens', column: 'purge_after', idColumn: 'token' }],
    };
    const store = await openWith(contribution);
    await addRuns(store, 'old', 2500, EXPIRED);
    await sql`insert into test_tokens (token, purge_after) values ('t1', ${EXPIRED}::timestamptz)`.execute(store.db);

    const options = { db: store.db, contributions: [contribution, tokens], batchSize: 1000, maxRuntimeMs: 5 * 60_000, clock };
    const first = await runRetention(options);
    expect(first.targets).toEqual([
      { module: 'testruns', table: 'test_runs', batches: 2, deleted: 2000, end: 'time' },
      { module: 'testtokens', table: 'test_tokens', batches: 0, deleted: 0, end: 'time' },
    ]);
    expect(await countOf(store, 'test_tokens')).toBe(1);

    const second = await runRetention(options);
    expect(second.targets).toEqual([
      { module: 'testruns', table: 'test_runs', batches: 1, deleted: 500, end: 'done' },
      { module: 'testtokens', table: 'test_tokens', batches: 1, deleted: 1, end: 'done' },
    ]);
    expect(await countOf(store, 'test_tokens')).toBe(0);
  });

  it('does not run while a different session holds the lock zelkova.retention', async () => {
    const contribution = runsContribution();
    const store = await openWith(contribution);
    await addRuns(store, 'old', 3, EXPIRED);

    const lock = await tryHoldAdvisoryLock(store.db, RETENTION_LOCK);
    expect(lock).not.toBeNull();
    const skipped = await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000 });
    expect(skipped).toEqual({ ran: false, targets: [] });
    expect(await countOf(store, 'test_runs')).toBe(3);

    await lock!.release();
    const ran = await runRetention({ db: store.db, contributions: [contribution], batchSize: 1000, maxRuntimeMs: 300_000 });
    expect(ran.ran).toBe(true);
    expect(await countOf(store, 'test_runs')).toBe(0);
  });

  it('runs once after each store.retention.interval, and stops when the job stops', async () => {
    const clock = manualClock();
    const contribution = runsContribution();
    const store = await openWith(contribution);
    await addRuns(store, 'old', 3, EXPIRED);

    let notify: (result: RetentionResult) => void = () => {};
    const job = startRetentionJob({
      db: store.db,
      contributions: [contribution],
      settings: { retention: { interval: '1m' } },
      clock,
      onRun: (result) => notify(result),
    });
    const nextRun = (): Promise<RetentionResult> =>
      new Promise((resolve) => {
        notify = resolve;
      });

    clock.advance(59_000);
    expect(await countOf(store, 'test_runs')).toBe(3);

    let run = nextRun();
    clock.advance(1_000);
    expect((await run).targets[0]).toMatchObject({ deleted: 3, end: 'done' });

    await addRuns(store, 'again', 2, EXPIRED);
    run = nextRun();
    clock.advance(60_000);
    expect((await run).targets[0]).toMatchObject({ deleted: 2 });

    await job.stop();
    await addRuns(store, 'late', 1, EXPIRED);
    clock.advance(60_000);
    // A stopped job starts no run, so the late run stays.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await countOf(store, 'test_runs')).toBe(1);
  });
});
