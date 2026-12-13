import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DatabaseAdapter, configureAdapter, markBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserAdapterSettings, BrowserDriver, BrowserSessions, BrowserWorker, StorageState } from '@zelkovajs/adapter-kit/contracts';
import { ZelkovaError, createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { AccountId, Caller, RequestId, RunId } from '../../src/contracts/index.js';
import { Zelkova, ZelkovaModule, defineRoles } from '../../src/index.js';
import type { RunningModules, StartedApplication } from '../../src/index.js';
import { testBrowserConnections } from '../../src/testing/browser.js';
import { TestClock } from '../../src/testing/clock.js';
import { configFile, migrated, newDatabase, newProject, testOptions } from '../support/app.js';
import type { Database, Project, TestEngine } from '../support/app.js';

import { FakeBrowser, sessionWith } from './support.js';

// The acceptance tests of SPECS.md, section "Browser connections", that name #414: the
// session check on a schedule (39 to 42). The clock of the testing module drives the
// scheduler, and a fake driver gives the result of each session check.

const PUBLIC_URL = 'http://localhost:8080';
const CONFIG = {
  server: { publicUrl: PUBLIC_URL, port: 0 },
  logs: { stdout: false, batchSize: 1 },
  identity: { requireMfaForAdmins: false },
  browser: { workerUrl: 'ws://browser-worker:3000/' },
  // One tick each hour, as in the testing module. A due time waits up to one tick.
  scheduler: { tick: '1h', missedGrace: '1h' },
  store: { retention: { interval: '1d' } },
};
const WORKER_ENV = { ZELKOVA_BROWSER_WORKER_SECRET: 'a'.repeat(64) };
// 09:00 in Seoul. The first 07:00 in Seoul is 22 hours later.
const START = Date.parse('2026-12-10T00:00:00Z');

/** The result of each call of `BrowserDriver.check`, in order. An empty list passes each check. */
const results: Array<'pass' | 'fail' | Error> = [];
const checked: Array<StorageState | null> = [];

@DatabaseAdapter({ kind: 'fake-browser-check' })
class CheckedBrowser extends FakeBrowser {
  override bind(sessions: BrowserSessions, worker: BrowserWorker, settings: BrowserAdapterSettings): BrowserDriver {
    const driver = super.bind(sessions, worker, settings);
    return {
      ...driver,
      check: async (state) => {
        checked.push(state);
        const next = results.shift() ?? 'pass';
        if (next instanceof Error) throw next;
        return next === 'pass' ? sessionWith('refreshed') : null;
      },
    };
  }
}
markBrowserAdapter(CheckedBrowser);

@ZelkovaModule({
  roles: defineRoles({ 'portal-user': ['connections:portal'] }),
  adapters: { portal: configureAdapter(CheckedBrowser, { connection: 'portal', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login' }) },
})
class CheckModule {}

const ids = createIdGenerator(systemClock);

let db: Database;
let project: Project;
let app: StartedApplication;
let modules: RunningModules;
let clock: TestClock;
let engine: TestEngine;
/** The owner of the instance, in a session. She holds zelkova:adapters and zelkova:schedules. */
let alice: Caller;
let aliceCookie: string;

beforeEach(async () => {
  results.length = 0;
  checked.length = 0;
  db = await newDatabase();
  project = await newProject({ 'zelkova.config.ts': configFile(CONFIG) });
  await migrated(db, project.dir);
  clock = new TestClock(START);
  engine = { memory: null, maxRunning: null };
  app = await Zelkova.create(CheckModule, { ...testOptions(db, project.dir, WORKER_ENV, engine), clock, instanceLockClock: systemClock });
  await app.start();
  modules = app.modules()!;
  const { account, inviteUrl } = await modules.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const response = await modules.server.fastify.inject({
    method: 'POST',
    url: `/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`,
    headers: { origin: PUBLIC_URL, 'content-type': 'application/json' },
    payload: JSON.stringify({ password: 'correct horse battery' }),
  });
  expect(response.statusCode, response.body).toBe(200);
  const setCookie = response.headers['set-cookie'];
  aliceCookie = (Array.isArray(setCookie) ? setCookie : [String(setCookie)]).map((c) => c.split(';')[0]).join('; ');
  alice = { accountId: account.id, accountKind: 'person', via: { kind: 'session' } };
});

afterEach(async () => {
  await app?.stop();
  await project.remove();
  await db.close();
});

async function person(role?: string): Promise<Caller> {
  const id = ids('acc');
  await db.pg.query(
    `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', 'member')`,
    [id, id, `${id}@example.com`],
  );
  if (role !== undefined) await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, $2, $1)`, [id, role]);
  return { accountId: id as AccountId, accountKind: 'person', via: { kind: 'session' } };
}

/** Moves the clock forward. Each timer fires in time order, and the runs move after each one. */
async function advance(ms: number): Promise<void> {
  const target = clock.ms + ms;
  while (clock.fireNext(target)) {
    await modules.scheduler.idle();
    await engine.memory!.idle();
  }
  clock.moveTo(target);
}

const update = (changes: { owner?: AccountId | null; check?: { cron: string; timezone?: string } | null }) =>
  modules.access.scope(() => modules.browser.connections.update(alice, 'portal', changes));

async function record() {
  const { rows } = await db.pg.query<{ id: string; name: string; workflow: string; run_as: string; cron: string; timezone: string; enabled: boolean; managed_by: string }>(
    `select id, name, workflow, run_as, cron, timezone, enabled, managed_by from schedules`,
  );
  return rows;
}

async function checkRuns() {
  const { rows } = await db.pg.query<{ id: RunId; status: string; created_at: Date; caller_account_id: string }>(
    `select id, status, created_at, caller_account_id from runs where workflow = 'zelkova.browser.check-session' order by created_at`,
  );
  return rows;
}

async function connection() {
  return modules.access.scope(() => modules.browser.connections.get(alice, 'portal'));
}

const seoulHour = (at: Date): string =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

describe('the session check on a schedule', () => {
  it('acceptance 39: a check of 0 7 * * * in Asia/Seoul runs once each day at 07:00 Seoul time, and each good check keeps active', async () => {
    const owner = await person();
    await update({ owner: owner.accountId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    await modules.browser.connections.upload(owner, 'portal', sessionWith('first'));

    await advance(2 * 24 * 60 * 60_000);

    const runs = await checkRuns();
    expect(runs.map((run) => ({ status: run.status, at: seoulHour(run.created_at), caller: run.caller_account_id }))).toEqual([
      { status: 'succeeded', at: '07:00', caller: owner.accountId },
      { status: 'succeeded', at: '07:00', caller: owner.accountId },
    ]);
    expect(runs[1]!.created_at.getTime() - runs[0]!.created_at.getTime()).toBe(24 * 60 * 60_000);
    // The check of the upload read the uploaded session. Each scheduled check read the session that the check before it wrote back.
    expect(checked.map((state) => state?.cookies[0]?.['value'])).toEqual(['first', 'refreshed', 'refreshed']);
    const view = await connection();
    expect(view.status).toBe('active');
    expect(view.lastCheck).toEqual({ at: runs[1]!.created_at.toISOString(), ok: true });
  });

  it('acceptance 40: a failed check sets expired and opens a re-login wait for the owner, and the login ends the check run', async () => {
    const owner = await person();
    await update({ owner: owner.accountId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    await modules.browser.connections.upload(owner, 'portal', sessionWith('first'));
    results.push('fail');

    await advance(23 * 60 * 60_000);

    const [run] = await checkRuns();
    expect(run?.status).toBe('waiting');
    const view = await connection();
    expect(view.status).toBe('expired');
    expect(view.lastCheck).toEqual({ at: run!.created_at.toISOString(), ok: false });
    const waiting = await modules.access.scope(() => modules.runtime.runs.list(owner, { waiting: 'mine' }));
    expect(waiting.items.map((item) => ({ id: item.id, wait: item.wait?.name }))).toEqual([{ id: run!.id, wait: 'relogin:portal:1' }]);
    const { rows } = await db.pg.query<{ answerable_by: object }>('select answerable_by from run_waits where run_id = $1', [run!.id]);
    expect(rows).toEqual([{ answerable_by: { account: owner.accountId, humanOnly: true } }]);

    await modules.browser.connections.upload(owner, 'portal', sessionWith('second'));
    await engine.memory!.idle();
    expect((await checkRuns()).map((item) => item.status)).toEqual(['succeeded']);
    // Each upload runs a check of its own. The check run then reads the session that the check of the second upload wrote back.
    expect(checked.map((state) => state?.cookies[0]?.['value'])).toEqual(['first', 'refreshed', 'second', 'refreshed']);
    expect((await connection()).status).toBe('active');
    expect((await connection()).lastCheck?.ok).toBe(true);
  });

  it('acceptance 41: a new owner changes runAs, a removed check removes the record, and PATCH of the record gets conflict', async () => {
    const first = await person();
    const second = await person();
    await update({ owner: first.accountId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    expect(await record()).toEqual([
      expect.objectContaining({ name: 'browser:portal', workflow: 'zelkova.browser.check-session', run_as: first.accountId, cron: '0 7 * * *', timezone: 'Asia/Seoul', enabled: true, managed_by: 'browser' }),
    ]);
    const { id } = (await record())[0]!;

    const patch = await modules.server.fastify.inject({
      method: 'PATCH',
      url: `/v1/admin/schedules/${id}`,
      headers: { origin: PUBLIC_URL, cookie: aliceCookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ enabled: false }),
    });
    expect(patch.statusCode, patch.body).toBe(409);
    expect(JSON.parse(patch.body)).toMatchObject({ error: { code: 'conflict', details: { reason: 'managed', managedBy: 'browser' } } });
    const remove = await modules.server.fastify.inject({ method: 'DELETE', url: `/v1/admin/schedules/${id}`, headers: { origin: PUBLIC_URL, cookie: aliceCookie } });
    expect(remove.statusCode).toBe(409);
    const fire = await modules.server.fastify.inject({ method: 'POST', url: `/v1/admin/schedules/${id}/fire`, headers: { origin: PUBLIC_URL, cookie: aliceCookie } });
    expect(fire.statusCode).toBe(409);
    const list = await modules.server.fastify.inject({ method: 'GET', url: '/v1/admin/schedules', headers: { origin: PUBLIC_URL, cookie: aliceCookie } });
    expect(JSON.parse(list.body).items).toEqual([expect.objectContaining({ id, managedBy: 'browser', enabled: true })]);

    await update({ owner: second.accountId });
    expect(await record()).toEqual([expect.objectContaining({ id, run_as: second.accountId, enabled: true })]);

    // With no owner, the check setting stays and the record goes.
    await update({ owner: null });
    expect(await record()).toEqual([]);
    expect((await connection()).check).toEqual({ cron: '0 7 * * *', timezone: 'Asia/Seoul', paused: false });
    await update({ owner: second.accountId });
    expect(await record()).toHaveLength(1);

    await update({ check: null });
    expect(await record()).toEqual([]);
  });

  it('a seed of the testing module with an owner makes the check record agree with the row (#623)', async () => {
    const first = await person();
    const second = await person();
    const seed = (owner: AccountId) => testBrowserConnections(modules).seed('portal', { owner, state: sessionWith('seeded') });
    await update({ owner: first.accountId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    const { id } = (await record())[0]!;

    // A new owner from the seed changes runAs of the same record.
    await seed(second.accountId);
    expect(await record()).toEqual([expect.objectContaining({ id, run_as: second.accountId, enabled: true })]);

    // With no owner, the record goes. A seed with an owner then adds the record again.
    await update({ owner: null });
    expect(await record()).toEqual([]);
    await seed(first.accountId);
    expect(await record()).toEqual([
      expect.objectContaining({ name: 'browser:portal', run_as: first.accountId, cron: '0 7 * * *', timezone: 'Asia/Seoul', enabled: true }),
    ]);
  });

  it('acceptance 42: a member cannot start or list the built-in workflow, and an administrator cannot schedule it', async () => {
    const member = await person('portal-user');
    const start = await modules.access
      .scope(() =>
        modules.runtime.router.submit({
          requestId: ids('req') as RequestId,
          receivedAt: clock.now().toISOString(),
          trigger: 'api',
          caller: member,
          workflow: 'zelkova.browser.check-session',
          input: { connection: 'portal' },
        }),
      )
      .catch((error: unknown) => error);
    expect(start).toBeInstanceOf(ZelkovaError);
    expect((start as ZelkovaError).code).toBe('not_found');

    const startable = await modules.access.scope(() => modules.runtime.router.startable(member));
    expect(startable.map((workflow) => workflow.name)).not.toContain('zelkova.browser.check-session');
    const own = await modules.access.scope(() => modules.runtime.router.startable(alice));
    expect(own.map((workflow) => workflow.name)).not.toContain('zelkova.browser.check-session');

    const create = await modules.server.fastify.inject({
      method: 'POST',
      url: '/v1/admin/schedules',
      headers: { origin: PUBLIC_URL, cookie: aliceCookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'check', workflow: 'zelkova.browser.check-session', input: { connection: 'portal' }, when: { cron: '0 7 * * *' }, runAs: alice.accountId }),
    });
    expect(create.statusCode, create.body).toBe(400);
    expect(JSON.parse(create.body)).toMatchObject({ error: { code: 'invalid_input' } });
    // The scheduler refuses it too, as an unknown workflow, if a caller passes the name check of the route.
    const direct = await modules.access
      .scope(() =>
        modules.scheduler.admin.create(alice, { name: 'check', workflow: 'zelkova.browser.check-session', input: { connection: 'portal' }, when: { cron: '0 7 * * *' }, runAs: alice.accountId }),
      )
      .catch((error: unknown) => error);
    expect(direct).toMatchObject({ code: 'invalid_input', details: { field: 'workflow' } });
    const workflows = await modules.server.fastify.inject({ method: 'GET', url: '/v1/admin/schedules/workflows', headers: { origin: PUBLIC_URL, cookie: aliceCookie } });
    expect(JSON.parse(workflows.body).items).toEqual([]);
  });

  it('pauses the record of a suspended owner, and the start turns it on again after the reactivation', async () => {
    const owner = await person();
    await update({ owner: owner.accountId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    await modules.scheduler.pauseSchedulesOf(owner.accountId);
    await db.pg.query(`update accounts set status = 'suspended' where id = $1`, [owner.accountId]);
    expect(await record()).toEqual([expect.objectContaining({ enabled: false })]);

    // A start while the owner is suspended keeps the record paused.
    await modules.browser.useSchedules(modules.scheduler.managed);
    const { rows } = await db.pg.query(`select enabled, paused_reason from schedules`);
    expect(rows).toEqual([{ enabled: false, paused_reason: 'account-suspended' }]);

    await db.pg.query(`update accounts set status = 'active' where id = $1`, [owner.accountId]);
    await modules.browser.useSchedules(modules.scheduler.managed);
    const again = await db.pg.query(`select enabled, paused_reason, next_due_at from schedules`);
    expect(again.rows).toEqual([{ enabled: true, paused_reason: null, next_due_at: new Date('2026-12-10T22:00:00Z') }]);
  });

  it('shows a paused check after the reactivation of the owner, and a save of the check setting turns it on again (#607)', async () => {
    const owner = await person();
    await update({ owner: owner.accountId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    expect((await connection()).check).toEqual({ cron: '0 7 * * *', timezone: 'Asia/Seoul', paused: false });
    await modules.scheduler.pauseSchedulesOf(owner.accountId);
    await db.pg.query(`update accounts set status = 'suspended' where id = $1`, [owner.accountId]);
    await db.pg.query(`update accounts set status = 'active' where id = $1`, [owner.accountId]);

    // The reactivation leaves the record paused, and the view shows it.
    expect((await connection()).check?.paused).toBe(true);
    const listed = await modules.access.scope(() => modules.browser.connections.list(alice));
    expect(listed.map((item) => item.check?.paused)).toEqual([true]);

    // The reply of the save already shows the record that the save turned on.
    const saved = await update({ check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    expect(saved.check).toEqual({ cron: '0 7 * * *', timezone: 'Asia/Seoul', paused: false });
    expect(await record()).toEqual([expect.objectContaining({ enabled: true })]);
  });

  it('a start removes the record of a connection that the code no longer declares', async () => {
    const owner = await person();
    await update({ owner: owner.accountId, check: { cron: '0 7 * * *' } });
    await db.pg.query(`update browser_connections set in_use = false`);
    await modules.browser.useSchedules(modules.scheduler.managed);
    expect(await record()).toEqual([]);
  });

  it('an error of the driver leaves the status and the last check as they were', async () => {
    const owner = await person();
    await update({ owner: owner.accountId });
    await modules.browser.connections.upload(owner, 'portal', sessionWith('first'));
    results.push(new ZelkovaError('source_unavailable', 'The site is down.', { reason: 'connection_failed', connection: 'portal' }));
    const failure = await modules.browser.checkSession('portal', new AbortController().signal, 'run_1').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'source_unavailable', details: { reason: 'connection_failed' } });
    const view = await connection();
    expect(view.status).toBe('active');
    expect(view.lastCheck).toBeNull();
    // The lease of the check is gone, so the next check gets a context.
    expect((await db.pg.query('select * from browser_leases')).rows).toEqual([]);
  });
});
