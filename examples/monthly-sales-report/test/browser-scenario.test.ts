import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { filterStorageState } from '@zelkovajs/adapter-kit/contracts';
import { startTestWorker } from '@zelkovajs/adapter-browser/testing';
import type { FakeSite, TestWorker } from '@zelkovajs/adapter-browser/testing';
import { FileSystemAdapter, ZelkovaModule, defineRoles } from '@zelkovajs/core';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';

import { appModuleOptions } from '../src/app.module.js';
import { withSupplierPortal } from '../src/supplier.module.js';
import { crmAdapter } from './support/crm-adapter.js';
import { acceptInvite, send } from './support/http.js';
import type { Session } from './support/http.js';
import { MemoryChat, link } from './support/memory-chat.js';
import { ScriptedModel } from './support/scripted-model.js';
import { PORTAL_LOGIN, startSupplierPortal } from './support/supplier-portal.js';

// The scenario of `docs/milestones/7-websites-without-an-api.md`: websites without an API.
// The test starts the fake supplier portal, a local browser worker and the example with
// the supplier portal on `startTestInstance`. A chat service adapter in memory stands in
// for Slack. Only the model, the database servers and the website are replaced. The test
// never reaches a real website. It needs the Chromium of playwright-core. Run this
// command once at the root of the repository:
// `pnpm --filter @zelkovajs/adapter-browser exec playwright-core install chromium`.
// docs/milestones/7-websites-without-an-api.md runs the same scenario by hand.

const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000.';
const CONNECTION = '/v1/browser-connections/supplier-portal';
/** The nightly report with the supplier numbers. The fake portal has a report only for 2026-10 and 2026-11. */
const NIGHTLY_INPUT = { month: '2026-11', region: 'kr', sendReminders: false, supplier: true };

let dir: string;
let mount: string;
let crmDb: PGlite;
let site: FakeSite;
let worker: TestWorker;
let instance: TestInstance;
let chat: MemoryChat;
let owner: Session;
let alice: Session;
let bob: Session;
let aliceId: string;
let scheduleId: string;
/** The report run of step 3. */
let firstRun: string;

/** Reads the run as `session` until `done` is true for it, for up to 30 seconds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the run fields that it checks.
async function runUntil(session: Session, runId: string, done: (run: Record<string, any>) => boolean) {
  const end = Date.now() + 30_000;
  for (;;) {
    const run = (await send(session, 'GET', `/v1/runs/${runId}`)).body;
    if (done(run)) return run;
    if (Date.now() > end) throw new Error(`The run ${runId} did not reach the state in 30 seconds. Last state: ${JSON.stringify(run)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Calls `read` until it returns a value, for up to 30 seconds. */
async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error('The value did not arrive in 30 seconds.');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The runs in the Inbox of the session: each run with an open wait that the person can answer. */
async function inbox(session: Session): Promise<Array<{ id: string; workflow: string; wait: { name: string } }>> {
  return (await send(session, 'GET', '/v1/runs?waiting=mine')).body.items;
}

/** The stored session of the connection, as the browser module reads it. */
async function storedSession(): Promise<{ sid: unknown; version: number }> {
  const { state, version } = await instance.app.modules()!.browser.sessions.read('supplier-portal');
  return { sid: state?.cookies.find((cookie) => cookie['name'] === 'sid')?.['value'], version };
}

/**
 * Logs in to the portal as `zelkova-browser login` does: the person creates an upload
 * code, the command reads the connection with the code, the person logs in with the
 * one-time code in a browser, and the command sends the session of the allowed origins.
 * The browser is headless, so the test needs no display. Returns the answer of the `PUT`.
 */
async function cliLogin(session: Session) {
  const created = await send(session, 'POST', `${CONNECTION}/upload-codes`);
  expect(created.status).toBe(201);
  const headers = { 'Zelkova-Upload-Code': created.body.code as string };
  const read = await fetch(`${instance.url}${CONNECTION}`, { headers });
  expect(read.status).toBe(200);
  const connection = (await read.json()) as { loginUrl: string; origins: string[] };

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(connection.loginUrl);
    await page.fill('#username', PORTAL_LOGIN.username);
    await page.fill('#password', PORTAL_LOGIN.password);
    await page.click('#submit');
    await page.fill('#code', PORTAL_LOGIN.code);
    await page.click('#submit');
    await page.locator('#logout').waitFor({ timeout: 10_000 });
    const state = filterStorageState(await context.storageState({ indexedDB: true }), connection.origins);
    const sent = await fetch(`${instance.url}${CONNECTION}/session`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(state),
    });
    return { status: sent.status, body: await sent.json() };
  } finally {
    await browser.close();
  }
}

describe.skipIf(!existsSync(chromium.executablePath()))('milestone 7 scenario: websites without an API', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zelkova-m7s-'));
    mount = await mkdtemp(join(tmpdir(), 'zelkova-m7s-reports-'));
    crmDb = await PGlite.create();
    await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));
    site = await startSupplierPortal();
    worker = await startTestWorker();

    const supplier = withSupplierPortal(appModuleOptions(FileSystemAdapter.configure({ mount })), site.origin);
    // A test role with the operation permission of the portal, but without the permission
    // of the browser connection. So step 6 reaches the check of the connection.
    const options = { ...supplier, roles: { ...supplier.roles, ...defineRoles({ 'supplier-viewer': ['supplier:read'] }) } };
    const model = ScriptedModel.configure({ turns: [{ text: DRAFT }, { text: DRAFT }, { text: DRAFT }], onRequest: () => {} });
    @ZelkovaModule({ ...options, adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) }, models: { default: model, private: model } })
    class BrowserScenarioModule {}

    // The owner signs in with a password only. A tick of one second fires a due time soon.
    instance = await startTestInstance(BrowserScenarioModule, {
      cwd: dir,
      consoleRoot: null,
      browserWorker: worker,
      env: { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false', ZELKOVA__SCHEDULER__TICK: '1s' },
    });
    const invited = await instance.app.modules()!.identity.createOwner({ email: 'owner@example.com', displayName: 'Owner' });
    owner = await acceptInvite(instance.url, invited.inviteUrl);
    const invite = async (email: string, displayName: string, appRoles: string[]) => {
      const response = await send(owner, 'POST', '/v1/admin/accounts', { email, displayName, appRoles });
      expect(response.status).toBe(201);
      return { id: response.body.account.id as string, session: await acceptInvite(instance.url, response.body.inviteUrl as string) };
    };
    const invitedAlice = await invite('alice@example.com', 'Alice', ['sales-analyst', 'supplier-reader']);
    aliceId = invitedAlice.id;
    alice = invitedAlice.session;
    // Bob can start the report, approve it and read the supplier context, but no role of
    // Bob has connections:supplier-portal.
    bob = (await invite('bob@example.com', 'Bob', ['sales-analyst', 'report-approver', 'supplier-viewer'])).session;

    // Slack in memory: Alice links her chat account, as in the milestone 4 scenario.
    const registered = await send(owner, 'POST', '/v1/admin/adapters', { name: 'memory-chat', provider: 'memory' });
    expect(registered.status).toBe(201);
    chat = new MemoryChat({ url: instance.url, credential: registered.body.credential as string, outboxWait: '1s' });
    chat.run().catch(() => {});
    await link(chat, alice, 'D-alice', 'U-alice');
  }, 120_000);

  afterAll(async () => {
    // Stop the chat adapter and the instance first, then the worker and the site.
    await chat?.stop().catch(() => {});
    await instance?.close();
    await worker?.close();
    await site?.close();
    await crmDb?.close();
    await rm(dir, { recursive: true, force: true });
    await rm(mount, { recursive: true, force: true });
  }, 60_000);

  it('step 1: the owner makes Alice the owner of supplier-portal, with the check 0 7 * * * in Asia/Seoul', async () => {
    const changed = await send(owner, 'PATCH', CONNECTION, { owner: aliceId, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ owner: aliceId, status: 'needs-login', check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });

    // The browser module keeps one schedule record for the check. It runs as Alice at 07:00 in Seoul.
    const record = await instance.app.modules()!.store.db.selectFrom('schedules').selectAll().where('name', '=', 'browser:supplier-portal').executeTakeFirstOrThrow();
    expect(record).toMatchObject({ workflow: 'zelkova.browser.check-session', cron: '0 7 * * *', timezone: 'Asia/Seoul', run_as: aliceId, managed_by: 'browser' });
    const seoul = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' });
    expect(seoul.format(record.next_due_at!)).toBe('07:00');
  });

  it('step 2: Alice logs in with an upload code, as zelkova-browser login does', async () => {
    const saved = await cliLogin(alice);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ name: 'supplier-portal', status: 'active', session: { updatedBy: aliceId } });
    // No reply holds the session.
    const { sid } = await storedSession();
    expect(JSON.stringify(saved.body)).not.toContain(String(sid));
  });

  it('step 3: the scheduled report downloads the supplier file, and the stored session has the refreshed cookie', async () => {
    const created = await send(owner, 'POST', '/v1/admin/service-accounts', {
      serviceName: 'nightly-reports',
      displayName: 'Nightly reports',
      appRoles: ['sales-analyst', 'supplier-reader'],
    });
    expect(created.status).toBe(201);
    const schedule = await send(owner, 'POST', '/v1/admin/schedules', {
      name: 'nightly-kr-report',
      workflow: 'monthly-sales-report',
      input: NIGHTLY_INPUT,
      when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' },
      runAs: created.body.id,
    });
    expect(schedule.status).toBe(201);
    scheduleId = schedule.body.id as string;
    const before = await storedSession();

    // "Fire now" in the console. The milestone 4 scenario checks the firing at 02:00.
    const fired = await send(owner, 'POST', `/v1/admin/schedules/${scheduleId}/fire`);
    expect(fired.body.outcome).toBe('started');
    firstRun = fired.body.runId as string;
    const run = await runUntil(owner, firstRun, (r) => r.status !== 'queued' && r.status !== 'running');
    expect(run).toMatchObject({ status: 'waiting', trigger: 'schedule', wait: { name: 'approve' } });
    expect(run.wait.question).toContain('| Widget A | 120 | 3600 |');
    expect(await readFile(join(mount, 'supplier/2026-11.csv'), 'utf8')).toBe('product,units,amount\nWidget A,120,3600\nWidget B,40,2000\n');

    // The portal gave a new cookie on each page. The run saved it with one write.
    const after = await storedSession();
    expect(after.version).toBe(before.version + 1);
    expect(after.sid).not.toBe(before.sid);
    expect((await send(alice, 'GET', CONNECTION)).body).toMatchObject({ status: 'active', session: { updatedBy: null } });

    // Bob approves, and the report holds the supplier numbers.
    const answered = await send(bob, 'POST', `/v1/runs/${firstRun}/answer`, { waitId: run.wait.id, value: { approve: true } });
    expect(answered.status).toBe(200);
    expect((await runUntil(owner, firstRun, (r) => r.status === 'succeeded')).status).toBe('succeeded');
    expect(await readFile(join(mount, 'monthly/kr/2026-11.md'), 'utf8')).toContain('Total amount: 5600');
  });

  it('step 4: the portal ends the session, the morning check fails, and Alice gets a notice in the Inbox and in Slack', async () => {
    site.endSessions();
    // The instance uses the system clock, so the test moves the due time of the check to
    // now. The test of #414 checks the firing at 07:00 in Seoul with the test clock.
    await instance.app.modules()!.store.db.updateTable('schedules').set({ next_due_at: new Date() }).where('name', '=', 'browser:supplier-portal').execute();

    const check = await until(async () => (await inbox(alice)).find((run) => run.workflow === 'zelkova.browser.check-session'));
    expect(check.wait.name).toMatch(/^relogin:supplier-portal:/);
    const connection = (await send(alice, 'GET', CONNECTION)).body;
    expect(connection).toMatchObject({ status: 'expired', lastCheck: { ok: false } });

    // One notice to the linked chat account of Alice, with the link to the login view.
    const notice = await until(async () => chat.notices[0]);
    expect(notice).toMatchObject({
      platformUser: 'U-alice',
      text: 'Log in to supplier-portal again.',
      link: { url: `${instance.url}/connections/supplier-portal/login` },
    });
    expect(chat.notices).toHaveLength(1);
  });

  it('step 5: the next report waits on the same connection, Alice logs in again, and both waits end', async () => {
    const fired = await send(owner, 'POST', `/v1/admin/schedules/${scheduleId}/fire`);
    expect(fired.body.outcome).toBe('started');
    const reportRun = fired.body.runId as string;
    const waiting = await runUntil(owner, reportRun, (r) => r.status === 'waiting');
    expect(waiting.wait.name).toMatch(/^relogin:supplier-portal:/);
    const waits = await inbox(alice);
    expect(waits.map((run) => run.workflow).sort()).toEqual(['monthly-sales-report', 'zelkova.browser.check-session']);
    const checkRun = waits.find((run) => run.workflow === 'zelkova.browser.check-session')!.id;

    // Alice logs in again. The new session answers both re-login waits.
    expect((await cliLogin(alice)).status).toBe(200);
    expect((await runUntil(alice, checkRun, (r) => r.status === 'succeeded')).status).toBe('succeeded');
    const next = await runUntil(owner, reportRun, (r) => r.status === 'waiting' && r.wait?.name === 'approve');
    expect(next.wait.question).toContain('Total amount: 5600');
    expect((await send(alice, 'GET', CONNECTION)).body).toMatchObject({ status: 'active', lastCheck: { ok: true } });

    // The run continued from its saved step: load-sales did not run again, and
    // supplier-report ran again only after the login.
    const steps = (await send(owner, 'GET', `/v1/runs/${reportRun}/steps`)).body.items as Array<{ name: string; status: string; attempts: number }>;
    expect(steps.find((step) => step.name === 'load-sales')).toMatchObject({ status: 'completed', attempts: 1 });
    expect(steps.find((step) => step.name === 'supplier-report')).toMatchObject({ status: 'completed', attempts: 2 });
    // One expiry gives one notice, also for two waiting runs.
    expect(chat.notices).toHaveLength(1);
  });

  it('step 6: Bob, without connections:supplier-portal, cannot run the report with the portal', async () => {
    const before = await storedSession();
    const started = await send(bob, 'POST', '/v1/workflows/monthly-sales-report/runs', { input: NIGHTLY_INPUT });
    expect(started.status).toBe(202);
    const run = await runUntil(bob, started.body.id as string, (r) => r.status === 'failed' || r.status === 'succeeded' || r.status === 'waiting');
    expect(run).toMatchObject({ status: 'failed', error: { code: 'permission_denied' } });
    // The access.denied entry names only the permission of the connection. The logger
    // writes its entries in batches, so the test reads the log until the entry is there.
    const denied = await until(async () => (await send(owner, 'GET', `/v1/admin/logs?run=${run.id}&kind=access.denied`)).body.items[0]);
    expect(denied.meta.missing).toBe('connections:supplier-portal');
    // The run opened no browser context, so the portal gave no new cookie.
    expect(await storedSession()).toEqual(before);
  });
});
