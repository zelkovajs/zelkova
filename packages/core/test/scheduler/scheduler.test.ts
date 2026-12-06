import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId, Schedule, ScheduleId } from '../../src/contracts/index.js';
import { firingKey } from '../../src/scheduler/index.js';
import { PUBLIC_URL, newSchedulerHarness } from './support/harness.js';
import type { SchedulerHarness } from './support/harness.js';

// SPECS.md, section "Scheduled tasks". Each test creates its schedules at 10:30 UTC on a
// winter day, so an hourly schedule is due at 11:00, 12:00 and so on.

const START = '2027-01-10T10:30:00.000Z';

let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function open(start = START, config: Record<string, unknown> = {}): Promise<SchedulerHarness> {
  h = await newSchedulerHarness(start, config);
  return h;
}

async function errorOf(promise: Promise<unknown>): Promise<ZelkovaError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ZelkovaError) return error;
    throw error;
  }
  throw new Error('The call did not fail.');
}

async function scheduleRow(h: SchedulerHarness, schedule: Schedule) {
  const { rows } = await h.db.pg.query<{ enabled: boolean; next_due_at: Date | null; paused_reason: string | null; last_run_id: string | null }>(
    'select enabled, next_due_at, paused_reason, last_run_id from schedules where id = $1',
    [schedule.id],
  );
  const row = rows[0]!;
  return { ...row, next_due_at: row.next_due_at === null ? null : new Date(row.next_due_at).toISOString() };
}

/** Answers the wait of a run of `long-report`, as the starter. */
async function finish(h: SchedulerHarness, runId: RunId): Promise<void> {
  const { rows } = await h.db.pg.query<{ id: string }>(`select id from run_waits where run_id = $1 and status = 'open'`, [runId]);
  const caller = { accountId: h.reporter, accountKind: 'service' as const, via: { kind: 'service-credentials' as const } };
  await h.modules.access.scope(() => h.modules.runtime.runs.answer(caller, runId, { waitId: rows[0]!.id as never, value: { done: true } }));
  await expect.poll(async () => (await h.modules.runtime.records.read(runId))?.status).toBe('succeeded');
}

describe('saving a schedule', () => {
  it('computes next_due_at from now in the time zone, and writes an admin entry', async () => {
    const h = await open('2027-01-01T00:00:00.000Z');
    const schedule = await h.create({ when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' } });
    expect(schedule).toMatchObject({
      when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' },
      input: { region: 'kr' },
      runAs: h.reporter,
      missed: 'skip',
      overlap: 'skip',
      enabled: true,
      nextDueAt: '2027-01-01T17:00:00.000Z',
      pausedReason: null,
      lastRunId: null,
    });
    await h.modules.logger.flush();
    const { rows } = await h.db.pg.query<{ account_id: string; meta: Record<string, string> }>(`select account_id, meta from logs where kind = 'admin' and meta->>'target' = $1`, [schedule.id]);
    expect(rows).toEqual([{ account_id: h.alice.accountId, meta: expect.objectContaining({ action: 'schedule.create' }) }]);
    // The input is encrypted.
    const stored = await h.db.pg.query<{ input_enc: Uint8Array }>('select input_enc from schedules where id = $1', [schedule.id]);
    expect(Buffer.from(stored.rows[0]!.input_enc).toString('utf8')).not.toContain('kr');
  });

  it('refuses an unknown workflow, a bad input, a bad cron expression and an unknown time zone with invalid_input', async () => {
    const h = await open();
    for (const [input, field] of [
      [{ workflow: 'missing' }, 'workflow'],
      [{ input: { region: 7 } }, 'input'],
      [{ when: { cron: '0 0 2 * * *' } }, 'when.cron'],
      [{ when: { cron: '0 2 * * *', timezone: 'Mars/Base' } }, 'when.timezone'],
      [{ runAs: 'acc_01JUNKNOWN0000000000000000' }, 'runAs'],
    ] as const) {
      const error = await errorOf(h.create(input as never));
      expect(error.code, field).toBe('invalid_input');
      expect(error.details?.['field'], field).toBe(field);
    }
  });

  it('acceptance test 9: refuses a schedule for an account without the permission, and names the account', async () => {
    const h = await open();
    const error = await errorOf(h.create({ workflow: 'payroll', input: {} }));
    expect(error.code).toBe('permission_denied');
    expect(error.message).toContain(h.reporter);
    expect(error.details).toMatchObject({ accountId: h.reporter, missing: ['finance:run'] });
  });

  it('refuses a caller without zelkova:schedules', async () => {
    const h = await open();
    const member = { accountId: h.reporter, accountKind: 'service' as const, via: { kind: 'session' as const } };
    const error = await errorOf(h.modules.access.scope(() => h.modules.scheduler.admin.list(member)));
    expect(error.code).toBe('permission_denied');
  });

  it('refuses a second schedule with the same name', async () => {
    const h = await open();
    await h.create({ name: 'nightly' });
    const error = await errorOf(h.create({ name: 'nightly' }));
    expect(error.code).toBe('conflict');
  });

  it('refuses a change of the account while a firing has no run yet', async () => {
    const h = await open();
    const schedule = await h.create({});
    await h.db.pg.query(
      `insert into schedule_firings (schedule_id, due_at, outcome, created_at, purge_after) values ($1, now(), 'started', now(), now() + interval '1 day')`,
      [schedule.id],
    );
    const update = (changes: object) => h.modules.access.scope(() => h.modules.scheduler.admin.update(h.alice, schedule.id, changes));
    const error = await errorOf(update({ input: { region: 'us' } }));
    expect(error).toMatchObject({ code: 'conflict', details: { reason: 'firing_pending' } });
    // A change that leaves the run alone passes, and it keeps next_due_at.
    h.clock.set('2027-01-10T11:00:05.000Z');
    expect(await update({ overlap: 'parallel' })).toMatchObject({ overlap: 'parallel', nextDueAt: '2027-01-10T11:00:00.000Z' });
  });

  it('loses no change when two saves of one schedule come at the same moment', async () => {
    const h = await open();
    const schedule = await h.create({ name: 'nightly' });
    const admin = h.modules.scheduler.admin;
    const scope = <T>(fn: () => Promise<T>) => h.modules.access.scope(fn);
    const results = await Promise.allSettled([
      scope(() => admin.update(h.alice, schedule.id, { overlap: 'queue' })),
      scope(() => admin.update(h.alice, schedule.id, { missed: 'catch-up' })),
    ]);
    const after = await scope(() => admin.get(h.alice, schedule.id));
    const refused = results.filter((result) => result.status === 'rejected');
    for (const result of refused) expect((result as PromiseRejectedResult).reason).toMatchObject({ code: 'conflict', details: { reason: 'changed' } });
    // Either both saves apply, or the second one gets conflict. A save never drops the other one.
    if (refused.length === 0) expect(after).toMatchObject({ overlap: 'queue', missed: 'catch-up' });
    else expect(refused).toHaveLength(1);
  });

  it('lists, reads, changes and removes a schedule', async () => {
    const h = await open();
    const schedule = await h.create({ name: 'nightly' });
    const admin = h.modules.scheduler.admin;
    const scope = <T>(fn: () => Promise<T>) => h.modules.access.scope(fn);
    expect((await scope(() => admin.list(h.alice))).map((s) => s.name)).toEqual(['nightly']);
    const changed = await scope(() => admin.update(h.alice, schedule.id, { enabled: false }));
    expect(changed).toMatchObject({ enabled: false, nextDueAt: null });
    const again = await scope(() => admin.update(h.alice, schedule.id, { enabled: true, when: { cron: '0 0 * * *' } }));
    expect(again).toMatchObject({ enabled: true, nextDueAt: '2027-01-11T00:00:00.000Z' });
    expect(await scope(() => admin.get(h.alice, schedule.id))).toEqual(again);
    await scope(() => admin.remove(h.alice, schedule.id));
    expect((await errorOf(scope(() => admin.get(h.alice, schedule.id)))).code).toBe('not_found');
  });
});

describe('the tick', () => {
  it('starts a run as the account of the schedule, with trigger schedule and the idempotency key of the due time', async () => {
    const h = await open();
    const schedule = await h.create({});
    h.clock.set('2027-01-10T11:00:10.000Z');
    await h.tick();
    const runs = await h.runsOf(schedule);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'schedule', caller_account_id: h.reporter, caller: { via: { kind: 'schedule', scheduleId: schedule.id } } });
    const { rows } = await h.db.pg.query<{ idempotency_key: string }>('select idempotency_key from runs where id = $1', [runs[0]!.id]);
    expect(rows[0]!.idempotency_key).toBe(firingKey(schedule.id, new Date('2027-01-10T11:00:00.000Z')));
    expect(await h.firingsOf(schedule)).toEqual([{ due_at: '2027-01-10T11:00:00.000Z', outcome: 'started', run_id: runs[0]!.id, error_code: null }]);
    expect(await scheduleRow(h, schedule)).toMatchObject({ next_due_at: '2027-01-10T12:00:00.000Z', last_run_id: runs[0]!.id });
    // The log entry of the request names the schedule.
    await h.modules.logger.flush();
    const logs = await h.db.pg.query<{ meta: Record<string, string> }>(`select meta from logs where kind = 'request' and run_id = $1`, [runs[0]!.id]);
    expect(logs.rows[0]!.meta).toMatchObject({ trigger: 'schedule', via: 'schedule', scheduleId: schedule.id });
    // A second tick in the same hour starts nothing.
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
  });

  it('acceptance test 2: gives the first run to a firing that has no run ID after a crash, and starts no second run', async () => {
    const h = await open();
    const schedule = await h.create({});
    h.clock.set('2027-01-10T11:00:10.000Z');
    await h.tick();
    const [run] = await h.runsOf(schedule);
    // The instance submitted the run, and stopped before it recorded the run ID.
    await h.db.pg.query('update schedule_firings set run_id = null where schedule_id = $1', [schedule.id]);
    h.clock.set('2027-01-10T11:00:25.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
    expect((await h.firingsOf(schedule))[0]).toMatchObject({ outcome: 'started', run_id: run!.id });
  });

  it('acceptance test 3: records three skipped-missed firings after three hours of downtime, and starts no run', async () => {
    const h = await open();
    const schedule = await h.create({});
    h.clock.set('2027-01-10T13:59:00.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(0);
    expect((await h.firingsOf(schedule)).map((f) => f.outcome)).toEqual(['skipped-missed', 'skipped-missed', 'skipped-missed']);
    expect(await scheduleRow(h, schedule)).toMatchObject({ next_due_at: '2027-01-10T14:00:00.000Z' });
    // The next due time fires on time.
    h.clock.set('2027-01-10T14:00:05.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
  });

  it('acceptance test 4: starts three runs with catch-up', async () => {
    const h = await open();
    const schedule = await h.create({ missed: 'catch-up' });
    h.clock.set('2027-01-10T13:59:00.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(3);
    expect((await h.firingsOf(schedule)).map((f) => f.outcome)).toEqual(['started', 'started', 'started']);
  });

  it('keeps only the newest scheduler.maxCatchUp missed due times', async () => {
    const h = await open(START, { scheduler: { tick: '1h', maxCatchUp: 2 } });
    const schedule = await h.create({ missed: 'catch-up' });
    h.clock.set('2027-01-10T13:59:00.000Z');
    await h.tick();
    expect((await h.firingsOf(schedule)).map((f) => f.outcome)).toEqual(['skipped-missed', 'started', 'started']);
  });

  it('acceptance test 5: records skipped-overlap while the previous run goes on', async () => {
    const h = await open();
    const schedule = await h.create({ workflow: 'long-report', input: {} });
    h.clock.set('2027-01-10T11:00:10.000Z');
    await h.tick();
    const [run] = await h.runsOf(schedule);
    expect(await h.settled(run!.id)).toBe('waiting');
    h.clock.set('2027-01-10T12:00:10.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
    expect((await h.firingsOf(schedule)).map((f) => f.outcome)).toEqual(['started', 'skipped-overlap']);
  });

  it('acceptance test 6: with queue, starts one run on the tick after the previous run ends, and nothing piles up', async () => {
    const h = await open();
    const schedule = await h.create({ workflow: 'long-report', input: {}, overlap: 'queue' });
    h.clock.set('2027-01-10T11:00:10.000Z');
    await h.tick();
    const [first] = await h.runsOf(schedule);
    expect(await h.settled(first!.id)).toBe('waiting');
    h.clock.set('2027-01-10T12:00:10.000Z');
    await h.tick();
    h.clock.set('2027-01-10T12:10:00.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
    // The run ends 20 minutes into the hour. The due time of 12:00 then fires, although it is older than scheduler.missedGrace.
    h.clock.set('2027-01-10T12:20:00.000Z');
    await finish(h, first!.id);
    h.clock.set('2027-01-10T12:20:15.000Z');
    await h.tick();
    const runs = await h.runsOf(schedule);
    expect(runs).toHaveLength(2);
    expect(await h.firingsOf(schedule)).toEqual([
      expect.objectContaining({ due_at: '2027-01-10T11:00:00.000Z', outcome: 'started' }),
      expect.objectContaining({ due_at: '2027-01-10T12:00:00.000Z', outcome: 'started', run_id: runs[1]!.id }),
    ]);
    // While the second run goes on, two more hours pass: one due time waits, and the other is skipped.
    h.clock.set('2027-01-10T13:00:10.000Z');
    await h.tick();
    h.clock.set('2027-01-10T14:00:10.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(2);
    expect((await h.firingsOf(schedule)).map((f) => [f.due_at, f.outcome])).toEqual([
      ['2027-01-10T11:00:00.000Z', 'started'],
      ['2027-01-10T12:00:00.000Z', 'started'],
      ['2027-01-10T14:00:00.000Z', 'skipped-overlap'],
    ]);
  });

  it('with queue, starts one run when the waiting due time and a new due time meet in one tick', async () => {
    const h = await open();
    const schedule = await h.create({ workflow: 'long-report', input: {}, overlap: 'queue' });
    h.clock.set('2027-01-10T11:00:10.000Z');
    await h.tick();
    const [first] = await h.runsOf(schedule);
    expect(await h.settled(first!.id)).toBe('waiting');
    h.clock.set('2027-01-10T12:00:10.000Z');
    await h.tick();
    // The run ends just before 13:00. The next tick sees the waiting 12:00 and the new 13:00.
    h.clock.set('2027-01-10T12:59:55.000Z');
    await finish(h, first!.id);
    h.clock.set('2027-01-10T13:00:05.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(2);
    expect((await h.firingsOf(schedule)).map((f) => [f.due_at, f.outcome])).toEqual([
      ['2027-01-10T11:00:00.000Z', 'started'],
      ['2027-01-10T12:00:00.000Z', 'started'],
    ]);
  });

  it('starts at most scheduler.maxCatchUp runs, the newest ones, when the missed due times fill more than one tick', async () => {
    const h = await open(START, { scheduler: { tick: '1h', maxCatchUp: 2 } });
    const schedule = await h.create({ missed: 'catch-up', when: { cron: '* * * * *' } });
    // 1,100 due times pass: more than one tick handles.
    h.clock.set('2027-01-11T04:50:30.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(0);
    await h.tick();
    const started = (await h.firingsOf(schedule)).filter((f) => f.outcome === 'started').map((f) => f.due_at);
    // 04:46 to 04:50 are within scheduler.missedGrace. The newest two missed due times are 04:44 and 04:45.
    expect(started).toEqual(['44', '45', '46', '47', '48', '49', '50'].map((m) => `2027-01-11T04:${m}:00.000Z`));
    expect(await h.runsOf(schedule)).toHaveLength(7);
  });

  it('acceptance test 7: fires a schedule at 02:30 in Europe/Berlin once at 03:00 on the spring day', async () => {
    const h = await open('2027-03-27T12:00:00.000Z');
    const schedule = await h.create({ when: { cron: '30 2 * * *', timezone: 'Europe/Berlin' } });
    expect(schedule.nextDueAt).toBe('2027-03-28T01:00:00.000Z');
    h.clock.set('2027-03-28T01:00:10.000Z');
    await h.tick();
    h.clock.set('2027-03-28T01:30:10.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
    expect(await scheduleRow(h, schedule)).toMatchObject({ next_due_at: '2027-03-29T00:30:00.000Z' });
  });

  it('acceptance test 8: disables each schedule of a suspended account with the reason account-suspended', async () => {
    const h = await open();
    const schedule = await h.create({});
    await h.modules.access.scope(() => h.modules.identity.admin.suspend(h.alice, h.reporter, 'The key leaked.'));
    let row = await scheduleRow(h, schedule);
    for (let i = 0; i < 100 && row.enabled; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      row = await scheduleRow(h, schedule);
    }
    expect(row).toMatchObject({ enabled: false, paused_reason: 'account-suspended', next_due_at: null });
    await h.modules.logger.flush();
    const { rows } = await h.db.pg.query(`select 1 from logs where kind = 'admin' and meta->>'action' = 'schedule.pause' and meta->>'target' = $1`, [schedule.id]);
    expect(rows).toHaveLength(1);
    // Reactivation does not enable the schedule again.
    await h.modules.access.scope(() => h.modules.identity.admin.reactivate(h.alice, h.reporter));
    expect(await scheduleRow(h, schedule)).toMatchObject({ enabled: false });
  });

  it('acceptance test 10: disables a one-off schedule after it fires, with no next_due_at', async () => {
    const h = await open();
    const schedule = await h.create({ when: { at: '2027-01-10T10:45:00.000Z' } });
    expect(schedule.nextDueAt).toBe('2027-01-10T10:45:00.000Z');
    h.clock.set('2027-01-10T10:45:10.000Z');
    await h.tick();
    expect(await h.runsOf(schedule)).toHaveLength(1);
    expect(await scheduleRow(h, schedule)).toMatchObject({ enabled: false, next_due_at: null });
  });

  it('records a firing that the router refuses as failed with its code, and keeps the timetable', async () => {
    const h = await open();
    const schedule = await h.create({});
    await h.db.pg.query(`delete from role_assignments where account_id = $1`, [h.reporter]);
    h.clock.set('2027-01-10T11:00:10.000Z');
    await h.tick();
    expect(await h.firingsOf(schedule)).toEqual([{ due_at: '2027-01-10T11:00:00.000Z', outcome: 'failed', run_id: null, error_code: 'permission_denied' }]);
    expect(await scheduleRow(h, schedule)).toMatchObject({ enabled: true, next_due_at: '2027-01-10T12:00:00.000Z' });
  });
});

describe('fireNow and firings', () => {
  it('starts one run and does not move next_due_at', async () => {
    const h = await open();
    const schedule = await h.create({});
    h.clock.set('2027-01-10T10:40:00.000Z');
    const firing = await h.modules.access.scope(() => h.modules.scheduler.admin.fireNow(h.alice, schedule.id));
    expect(firing).toMatchObject({ dueAt: '2027-01-10T10:40:00.000Z', outcome: 'started', errorCode: null });
    expect(await h.runsOf(schedule)).toEqual([expect.objectContaining({ id: firing.runId })]);
    expect(await scheduleRow(h, schedule)).toMatchObject({ next_due_at: '2027-01-10T11:00:00.000Z' });
  });

  it('pages the firings, newest first', async () => {
    const h = await open();
    const schedule = await h.create({});
    h.clock.set('2027-01-13T10:59:00.000Z');
    await h.tick();
    const admin = h.modules.scheduler.admin;
    const first = await h.modules.access.scope(() => admin.firings(h.alice, schedule.id));
    expect(first.items).toHaveLength(50);
    expect(first.items[0]!.dueAt).toBe('2027-01-13T10:00:00.000Z');
    const second = await h.modules.access.scope(() => admin.firings(h.alice, schedule.id, first.next));
    expect(second.items).toHaveLength(72 - 50);
    expect(second.next).toBeUndefined();
  });
});

describe('the routes of /v1/admin/schedules', () => {
  it('creates, fires and lists a schedule through HTTP with a session', async () => {
    const h = await open();
    const headers = { cookie: h.aliceCookie, origin: PUBLIC_URL };
    const json = { ...headers, 'content-type': 'application/json' };
    const created = await h.modules.server.fastify.inject({
      method: 'POST',
      url: '/v1/admin/schedules',
      headers: json,
      payload: JSON.stringify({ name: 'nightly-sales-kr', workflow: 'hourly-report', input: { region: 'kr' }, when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' }, runAs: h.reporter }),
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: ScheduleId }>().id;
    const fired = await h.modules.server.fastify.inject({ method: 'POST', url: `/v1/admin/schedules/${id}/fire`, headers });
    expect(fired.statusCode).toBe(200);
    expect(fired.json()).toMatchObject({ outcome: 'started' });
    const patched = await h.modules.server.fastify.inject({ method: 'PATCH', url: `/v1/admin/schedules/${id}`, headers: json, payload: JSON.stringify({ overlap: 'queue' }) });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ overlap: 'queue' });
    const firings = await h.modules.server.fastify.inject({ method: 'GET', url: `/v1/admin/schedules/${id}/firings`, headers });
    expect(firings.json<{ items: unknown[] }>().items).toHaveLength(1);
    const list = await h.modules.server.fastify.inject({ method: 'GET', url: '/v1/admin/schedules', headers });
    expect(list.json<{ items: { id: string }[] }>().items.map((s) => s.id)).toEqual([id]);
    const removed = await h.modules.server.fastify.inject({ method: 'DELETE', url: `/v1/admin/schedules/${id}`, headers });
    expect(removed.statusCode).toBe(204);
  });

  it('lists each workflow with its input schema, also a workflow that the administrator may not start', async () => {
    const h = await open();
    const headers = { cookie: h.aliceCookie, origin: PUBLIC_URL };
    const startable = await h.modules.server.fastify.inject({ method: 'GET', url: '/v1/workflows', headers });
    expect(startable.json<{ items: { name: string }[] }>().items.map((w) => w.name)).not.toContain('payroll');
    const response = await h.modules.server.fastify.inject({ method: 'GET', url: '/v1/admin/schedules/workflows', headers });
    expect(response.statusCode).toBe(200);
    const items = response.json<{ items: { name: string; inputSchema: { properties?: object } }[] }>().items;
    expect(items.map((w) => w.name)).toEqual(['hourly-report', 'long-report', 'payroll']);
    expect(items[0]!.inputSchema.properties).toHaveProperty('region');
    const member = { accountId: h.reporter, accountKind: 'service' as const, via: { kind: 'session' as const } };
    const error = await errorOf(h.modules.access.scope(() => h.modules.scheduler.admin.workflows(member)));
    expect(error.code).toBe('permission_denied');
  });
});
