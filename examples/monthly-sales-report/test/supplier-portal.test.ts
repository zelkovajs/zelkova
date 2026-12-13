import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestWorker } from '@zelkovajs/adapter-browser/testing';
import type { FakeSite, TestWorker } from '@zelkovajs/adapter-browser/testing';
import { FileSystemAdapter, ZelkovaModule } from '@zelkovajs/core';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';

import { appModuleOptions } from '../src/app.module.js';
import { withSupplierPortal } from '../src/supplier.module.js';
import { crmAdapter } from './support/crm-adapter.js';
import { acceptInvite, send } from './support/http.js';
import type { Session } from './support/http.js';
import { ScriptedModel } from './support/scripted-model.js';
import { SUPPLIER_CSV, startSupplierPortal } from './support/supplier-portal.js';

// The browser adapter of the supplier portal on a real browser. The test starts the fake
// supplier portal, a local browser worker and the example with the supplier portal on
// `startTestInstance`. It never reaches a real website. It needs the Chromium of
// playwright-core. Run this command once at the root of the repository:
// `pnpm --filter @zelkovajs/adapter-browser exec playwright-core install chromium`.

const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000.';
const INPUT = { month: '2026-11', region: 'kr', sendReminders: false, supplier: true };

let dir: string;
let mount: string;
let crmDb: PGlite;
let site: FakeSite;
let worker: TestWorker;
let instance: TestInstance;
let alice: Session;
let bob: Session;
let aliceId: `acc_${string}`;

/** Reads the run until `done` is true, for up to 20 seconds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the run fields that it checks.
async function runUntil(session: Session, runId: string, done: (run: Record<string, any>) => boolean) {
  const end = Date.now() + 20_000;
  for (;;) {
    const run = (await send(session, 'GET', `/v1/runs/${runId}`)).body;
    if (done(run) || Date.now() > end) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Starts the report as Alice, and waits until the run waits or ends. */
async function startReport() {
  const started = await send(alice, 'POST', '/v1/workflows/monthly-sales-report/runs', { input: INPUT });
  expect(started.status).toBe(202);
  return runUntil(alice, started.body.id as string, (run) => ['waiting', 'succeeded', 'failed', 'cancelled'].includes(run.status as string));
}

describe.skipIf(!existsSync(chromium.executablePath()))('the supplier portal on the test worker', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zelkova-m7-'));
    mount = await mkdtemp(join(tmpdir(), 'zelkova-m7-reports-'));
    crmDb = await PGlite.create();
    await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));
    site = await startSupplierPortal();
    worker = await startTestWorker();

    // The application module with the supplier portal on the origin of the fake portal,
    // the embedded crm database and a scripted model.
    const options = withSupplierPortal(appModuleOptions(FileSystemAdapter.configure({ mount })), site.origin);
    const model = ScriptedModel.configure({ turns: [{ text: DRAFT }, { text: DRAFT }], onRequest: () => {} });
    @ZelkovaModule({ ...options, adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) }, models: { default: model, private: model } })
    class SupplierTestModule {}

    instance = await startTestInstance(SupplierTestModule, {
      cwd: dir,
      consoleRoot: null,
      browserWorker: worker,
      env: { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' },
    });
    const invited = await instance.app.modules()!.identity.createOwner({ email: 'owner@example.com', displayName: 'Owner' });
    const owner = await acceptInvite(instance.url, invited.inviteUrl);
    const invite = async (email: string, displayName: string, appRoles: string[]) => {
      const response = await send(owner, 'POST', '/v1/admin/accounts', { email, displayName, appRoles });
      expect(response.status).toBe(201);
      return { id: response.body.account.id as `acc_${string}`, session: await acceptInvite(instance.url, response.body.inviteUrl as string) };
    };
    const invitedAlice = await invite('alice@example.com', 'Alice', ['sales-analyst', 'supplier-reader']);
    aliceId = invitedAlice.id;
    alice = invitedAlice.session;
    bob = (await invite('bob@example.com', 'Bob', ['report-approver'])).session;
  }, 120_000);

  afterAll(async () => {
    // Close the instance first, then the worker and the site.
    await instance?.close();
    await worker?.close();
    await site?.close();
    await crmDb?.close();
    await rm(dir, { recursive: true, force: true });
    await rm(mount, { recursive: true, force: true });
  }, 60_000);

  it('downloads the supplier report through the browser, and the published report holds its numbers', async () => {
    // Alice owns the connection, and her session is valid.
    await instance.browser.seed('supplier-portal', { owner: aliceId, state: site.newSession() });

    const run = await startReport();
    expect(run.status).toBe('waiting');
    expect(run.wait.question).toContain('| Widget A | 120 | 3600 |');
    expect(await readFile(join(mount, 'supplier/2026-11.csv'), 'utf8')).toBe(SUPPLIER_CSV['2026-11']);

    const answered = await send(bob, 'POST', `/v1/runs/${run.id}/answer`, { waitId: run.wait.id, value: { approve: true } });
    expect(answered.status).toBe(200);
    expect((await runUntil(alice, run.id as string, (r) => r.status === 'succeeded')).status).toBe('succeeded');
    const report = await readFile(join(mount, 'monthly/kr/2026-11.md'), 'utf8');
    expect(report).toContain('Total amount: 5600');
  });

  it('waits for a login after the portal ends the session, and continues after the login', async () => {
    await instance.browser.seed('supplier-portal', { owner: aliceId, state: site.newSession() });
    site.endSessions();

    const run = await startReport();
    expect(run.status).toBe('waiting');
    expect(run.wait.name).toMatch(/^relogin:supplier-portal:/);

    // Alice logs in again, as in the login view or with the CLI login.
    await instance.browser.completeLogin('supplier-portal', { state: site.newSession() });
    const next = await runUntil(alice, run.id as string, (r) => r.status === 'waiting' && r.wait?.name === 'approve');
    expect(next.wait.question).toContain('Total amount: 5600');
  });
});
