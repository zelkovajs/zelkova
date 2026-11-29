import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId, RunId } from '../../src/contracts/index.js';
import { runRetention } from '../../src/store/index.js';
import type { OpenSystemStore } from '../../src/store/index.js';

import { deleteExpiredRunEntries, loggerContribution } from '../../src/logger/index.js';
import type { NewLogEntry } from '../../src/logger/index.js';
import { manualClock } from './support/clock.js';
import type { ManualClock } from './support/clock.js';
import { newLoggerHarness } from './support/harness.js';
import type { LoggerHarness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;
const run = 'run_01JD3Q0000000000000000000C' as RunId;
const other = 'run_01JD3Q0000000000000000000E' as RunId;
const later = 'run_01JD3Q0000000000000000000F' as RunId;

const DAY = 24 * 60 * 60_000;

function step(runId: RunId, index: number): NewLogEntry {
  return { kind: 'step', runId, name: `step-${index}`, outcome: 'ok', meta: { index } };
}

async function runIdsOf(store: OpenSystemStore): Promise<(string | null)[]> {
  const rows = await store.db.selectFrom('logs').select('run_id').orderBy('id').execute();
  return rows.map((row) => row.run_id);
}

async function expiryRows(store: OpenSystemStore): Promise<{ run_id: string; purge_after: string }[]> {
  const rows = await store.db.selectFrom('log_run_expiry').selectAll().orderBy('run_id').execute();
  return rows.map((row) => ({ run_id: row.run_id, purge_after: new Date(row.purge_after).toISOString() }));
}

function retentionOnce(store: OpenSystemStore, clock: ManualClock) {
  return runRetention({ db: store.db, contributions: [loggerContribution], batchSize: 1000, maxRuntimeMs: 300_000, clock, out: () => {} });
}

describe('Logger retention', () => {
  let harness: LoggerHarness | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('acceptance 8: the job deletes an admin entry 13 months old, and keeps one 11 months old', async () => {
    const clock = manualClock(new Date('2025-01-01T00:00:00.000Z'));
    harness = await newLoggerHarness({ clock, settings: { stdout: false } });
    const { store, logger } = harness;

    await store.transaction((tx) => logger.writeInTx(tx, { kind: 'admin', accountId: admin, outcome: 'ok', name: 'old' }));
    clock.advance(61 * DAY);
    await store.transaction((tx) => logger.writeInTx(tx, { kind: 'admin', accountId: admin, outcome: 'ok', name: 'new' }));
    // The first entry is now 13 months old, and the second is 11 months old.
    clock.advance(334 * DAY);

    const result = await retentionOnce(store, clock);

    expect(result.targets).toEqual([
      { module: 'logger', table: 'logs', batches: 1, deleted: 1, end: 'done' },
      { module: 'logger', table: 'log_run_expiry', batches: 0, deleted: 0, end: 'done' },
    ]);
    const rows = await store.db.selectFrom('logs').select('name').execute();
    expect(rows).toEqual([{ name: 'new' }]);
  });

  it('deletes the entries of a run and its log_run_expiry row after the time of expireRun', async () => {
    const clock = manualClock();
    harness = await newLoggerHarness({ clock, settings: { stdout: false } });
    const { store, logger } = harness;

    logger.write(step(run, 1));
    logger.write(step(other, 1));
    logger.write(step(later, 1));
    await logger.flush();
    await store.transaction(async (tx) => {
      await logger.expireRun(tx, run, new Date(clock.now().getTime() + 30 * DAY).toISOString());
      await logger.expireRun(tx, later, new Date(clock.now().getTime() + 60 * DAY).toISOString());
    });
    // The logger flushes this entry after expireRun. The rule deletes it by its run ID.
    logger.write(step(run, 2));
    await logger.flush();
    expect(await runIdsOf(store)).toEqual([run, other, later, run]);

    clock.advance(29 * DAY);
    await retentionOnce(store, clock);
    expect(await runIdsOf(store)).toEqual([run, other, later, run]);

    clock.advance(2 * DAY);
    const result = await retentionOnce(store, clock);

    expect(result.targets).toEqual([
      { module: 'logger', table: 'logs', batches: 0, deleted: 0, end: 'done' },
      { module: 'logger', table: 'log_run_expiry', batches: 1, deleted: 1, end: 'done' },
    ]);
    expect(await runIdsOf(store)).toEqual([other, later]);
    expect((await expiryRows(store)).map((row) => row.run_id)).toEqual([later]);
  });

  it('writes expireRun in the transaction of the caller, and a later call replaces the time', async () => {
    const clock = manualClock();
    harness = await newLoggerHarness({ clock, settings: { stdout: false } });
    const { store, logger } = harness;

    await expect(
      store.transaction(async (tx) => {
        await logger.expireRun(tx, run, '2026-12-01T00:00:00.000Z');
        throw new Error('the run does not finish');
      }),
    ).rejects.toThrow('the run does not finish');
    expect(await expiryRows(store)).toEqual([]);

    await store.transaction((tx) => logger.expireRun(tx, run, '2026-12-01T00:00:00.000Z'));
    await store.transaction((tx) => logger.expireRun(tx, run, '2027-01-01T00:00:00.000Z'));
    expect(await expiryRows(store)).toEqual([{ run_id: run, purge_after: '2027-01-01T00:00:00.000Z' }]);

    await expect(store.transaction((tx) => logger.expireRun(tx, run, 'soon'))).rejects.toMatchObject({ code: 'internal' });
  });

  it('keeps the entries of a run whose time moved later before the hook ran', async () => {
    const clock = manualClock();
    harness = await newLoggerHarness({ clock, settings: { stdout: false } });
    const { store, logger } = harness;

    logger.write(step(run, 1));
    await logger.flush();
    await store.transaction((tx) => logger.expireRun(tx, run, new Date(clock.now().getTime() + 60 * DAY).toISOString()));

    // The job read the run in a batch at an earlier time. Then expireRun moved the time later.
    await deleteExpiredRunEntries([run], { db: store.db, now: new Date(clock.now().getTime() + 30 * DAY) });
    expect(await runIdsOf(store)).toEqual([run]);

    await deleteExpiredRunEntries([run], { db: store.db, now: new Date(clock.now().getTime() + 61 * DAY) });
    expect(await runIdsOf(store)).toEqual([]);
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from log_run_expiry`.execute(store.db);
    expect(rows[0]!.n).toBe(1);
  });
});
