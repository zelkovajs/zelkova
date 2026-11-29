import { afterEach, describe, expect, it } from 'vitest';

import { systemClock } from '../../src/contracts/index.js';
import type { Clock, RunId } from '../../src/contracts/index.js';
import { loggerContribution } from '../../src/logger/index.js';
import { runRetention } from '../../src/store/index.js';
import type { StoreContribution } from '../../src/store/index.js';

import { RUNS_RETENTION, dbosExecutor, dbosRuntimeContribution, runtimeContribution } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  harness = await newHarness({ settings: { defaultRetention: '1m' }, ...options });
  return harness;
}

/** A clock at the given time. The retention job reads only `now`. */
function at(time: Date): Clock {
  return { ...systemClock, now: () => time };
}

function retentionOnce(h: Harness, contribution: StoreContribution, now: Date) {
  return runRetention({
    db: h.store.db,
    contributions: [loggerContribution, contribution],
    batchSize: 1000,
    maxRuntimeMs: 300_000,
    clock: at(now),
    out: () => {},
  });
}

async function submitAndFinish(h: Harness): Promise<RunId> {
  const { run } = await h.access.scope(() =>
    h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
  );
  await h.executor.succeed(h.executor.enqueued[0]!, { draft: 'Sales rose.' });
  return run.id;
}

async function logRunIds(h: Harness): Promise<(string | null)[]> {
  const rows = await h.store.db.selectFrom('logs').select('run_id').where('run_id', 'is not', null).execute();
  return rows.map((row) => row.run_id);
}

async function expiryOf(h: Harness, id: RunId): Promise<Date | undefined> {
  const row = await h.store.db.selectFrom('log_run_expiry').select('purge_after').where('run_id', '=', id).executeTakeFirst();
  return row === undefined ? undefined : new Date(row.purge_after);
}

describe('run retention', () => {
  it('gives the contribution of the runtime a runs target with no hook', () => {
    expect(RUNS_RETENTION).toEqual({ table: 'runs', column: 'purge_after' });
    expect(runtimeContribution.retention).toEqual([RUNS_RETENTION]);
  });

  it('gives each finished run and its log entries the same expiry, in the transaction of the status change', async () => {
    const h = await start();
    const succeeded = await submitAndFinish(h);
    const row = await h.runtime.records.read(succeeded);
    expect(row!.purge_after).not.toBeNull();
    expect((await expiryOf(h, succeeded))?.toISOString()).toBe(row!.purge_after!.toISOString());

    const { run } = await h.access.scope(() =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-11' })),
    );
    await h.runtime.records.transition({ id: run.id, from: 'queued', to: 'running' });
    // A run that is not finished has no expiry.
    expect(await expiryOf(h, run.id)).toBeUndefined();
    await h.runtime.records.transition({
      id: run.id,
      from: 'running',
      to: 'failed',
      error: { code: 'source_unavailable', step: 'load', message: 'The CRM is down.' },
      retentionMs: 5_000,
    });
    const failed = await h.runtime.records.read(run.id);
    expect((await expiryOf(h, run.id))?.toISOString()).toBe(failed!.purge_after!.toISOString());

    // A change that lost its race changes no expiry.
    const lost = await h.runtime.records.transition({ id: run.id, from: 'running', to: 'succeeded', retentionMs: 999_999 });
    expect(lost).toBe(false);
    expect((await expiryOf(h, run.id))?.toISOString()).toBe(failed!.purge_after!.toISOString());
  });

  it('deletes a finished run and its log entries after its retention time', async () => {
    const h = await start();
    const id = await submitAndFinish(h);
    await h.logger.flush();
    const row = await h.runtime.records.read(id);
    expect(await logRunIds(h)).toContain(id);

    // Before the retention time, the run and its entries stay.
    const early = await retentionOnce(h, runtimeContribution, new Date(row!.purge_after!.getTime() - 1));
    expect(early.targets.find((t) => t.table === 'runs')).toMatchObject({ deleted: 0, end: 'done' });
    expect(await h.runtime.records.read(id)).toBeDefined();

    const result = await retentionOnce(h, runtimeContribution, new Date(row!.purge_after!.getTime() + 1));
    expect(result.targets).toEqual([
      { module: 'logger', table: 'logs', batches: 0, deleted: 0, end: 'done' },
      { module: 'logger', table: 'log_run_expiry', batches: 1, deleted: 1, end: 'done' },
      { module: 'runtime', table: 'runs', batches: 1, deleted: 1, end: 'done' },
    ]);
    expect(await h.runtime.records.read(id)).toBeUndefined();
    expect(await logRunIds(h)).not.toContain(id);
    expect(await expiryOf(h, id)).toBeUndefined();
  });

  it('keeps a run that is not finished', async () => {
    const h = await start();
    const { run } = await h.access.scope(() =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    await retentionOnce(h, runtimeContribution, new Date(Date.now() + 365 * 24 * 60 * 60_000));
    expect((await h.runtime.records.read(run.id))?.status).toBe('queued');
  });
});

describe('run retention on DBOS', () => {
  it('acceptance 34: the retention job deletes an expired run, and its DBOS workflow and saved steps go too', async () => {
    const dbos = new FakeDbos();
    const h = await start({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    const contribution = dbosRuntimeContribution({ databaseUrl: 'postgres://db/zelkova', dbos });
    const { run } = await h.access.scope(() =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    await Promise.all(dbos.runs);
    await h.logger.flush();
    const row = await h.runtime.records.read(run.id);
    expect(row?.status).toBe('succeeded');
    expect(dbos.steps.filter((s) => s.workflowID === run.id)).not.toHaveLength(0);

    await retentionOnce(h, contribution, new Date(row!.purge_after!.getTime() + 1));

    expect(dbos.deleted).toEqual([[run.id]]);
    expect(dbos.started.filter((s) => s.workflowID === run.id)).toEqual([]);
    expect(dbos.steps.filter((s) => s.workflowID === run.id)).toEqual([]);
    expect(await h.runtime.records.read(run.id)).toBeUndefined();
    expect(await logRunIds(h)).not.toContain(run.id);
  });

  it('keeps the runs of the batch if DBOS cannot delete their workflows', async () => {
    const dbos = new FakeDbos();
    const h = await start({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    const contribution = dbosRuntimeContribution({ databaseUrl: 'postgres://db/zelkova', dbos });
    const { run } = await h.access.scope(() =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    await Promise.all(dbos.runs);
    const row = await h.runtime.records.read(run.id);
    const deleteWorkflows = dbos.deleteWorkflows.bind(dbos);
    dbos.deleteWorkflows = async () => {
      throw new Error('The DBOS database is down.');
    };

    const failed = await retentionOnce(h, contribution, new Date(row!.purge_after!.getTime() + 1));
    expect(failed.targets.find((t) => t.table === 'runs')).toMatchObject({ deleted: 0, end: 'hook_failed' });
    expect(await h.runtime.records.read(run.id)).toBeDefined();

    dbos.deleteWorkflows = deleteWorkflows;
    const next = await retentionOnce(h, contribution, new Date(row!.purge_after!.getTime() + 1));
    expect(next.targets.find((t) => t.table === 'runs')).toMatchObject({ deleted: 1, end: 'done' });
    expect(await h.runtime.records.read(run.id)).toBeUndefined();
  });
});
