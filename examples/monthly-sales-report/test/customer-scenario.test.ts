import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { StorageAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, FileInfo } from '@zelkovajs/adapter-kit/contracts';
import { FileSystemAdapter, ZelkovaModule } from '@zelkovajs/core';
import { createTestingModule, scriptedLlm, startTestInstance } from '@zelkovajs/core/testing';
import type { TestCaller, TestingModule } from '@zelkovajs/core/testing';
import { createGcpKmsKeyProvider } from '@zelkovajs/key-gcp-kms';

// The fake Cloud KMS of the package tests. No test reaches a real service.
import { FAKE_TOKEN, startFakeKms } from '../../../packages/key-gcp-kms/test/support/fake-kms.js';
import type { FakeKms } from '../../../packages/key-gcp-kms/test/support/fake-kms.js';
import { appModuleOptions } from '../src/app.module.js';
import { CrmContext } from '../src/contexts/crm.context.js';
import { ReportsContext } from '../src/contexts/reports.context.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { MonthlySalesReport } from '../src/workflows/monthly-sales-report.workflow.js';
import { ReadReport } from '../src/workflows/read-report.workflow.js';
import { crmAdapter } from './support/crm-adapter.js';
import { ScriptedModel } from './support/scripted-model.js';

// The milestone 6 scenario of WHITEPAPER.md, section Milestones: running for a customer.
// The testing module runs one instance on an embedded database, so this test runs the
// parts of the scenario that one instance shows. A directory stands in for the office
// NAS, and `run.restart()` stands in for the loss of an instance. The opt-in test
// `packages/core/test/instances-postgres.test.ts` runs two instance processes on a real
// PostgreSQL server: the SIGKILL of an instance, `zelkova migrate` and a rolling restart.
// docs/milestones/6-running-for-a-customer.md runs the scenario by hand.

const KEY = 'projects/zelkova-example/locations/europe-west3/keyRings/zelkova/cryptoKeys/master';
const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000.';
const ALICE: TestCaller = { name: 'alice', permissions: roles['sales-analyst'] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };

let crmDb: PGlite;
let kms: FakeKms;
let dir: string;
/** The NAS of the organization of arrangement A, and the office server of arrangement B. */
let nasA: string;
let nasB: string;
let t: TestingModule | undefined;
/** When it is set, the next write to the NAS calls it once before the write. */
let beforeWrite: (() => Promise<void>) | null = null;

/** The file system adapter on the NAS mount, with a hook before each write. */
@StorageAdapter({ kind: 'fs' })
class NasAdapter extends FileSystemAdapter {
  override async put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo> {
    const hook = beforeWrite;
    beforeWrite = null;
    await hook?.();
    return super.put(path, body, options, ctx);
  }
}

/** The application of the example on the testing module, with the reports on `nas`. */
function deployment(nas: string): Promise<TestingModule> {
  const model = scriptedLlm([{ text: DRAFT }]);
  return createTestingModule({
    workflows: [MonthlySalesReport, ReadReport],
    tools,
    roles,
    contexts: { crm: CrmContext, reports: ReportsContext },
    adapters: { 'crm-db': crmAdapter(crmDb), 'reports-store': NasAdapter.configure({ mount: nas }) },
    llm: { private: model, default: model },
    caller: ALICE,
  });
}

beforeAll(async () => {
  crmDb = await PGlite.create();
  await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));
  kms = await startFakeKms();
  kms.addKey(KEY);
  dir = await mkdtemp(join(tmpdir(), 'zelkova-m6-'));
  nasA = await mkdtemp(join(tmpdir(), 'zelkova-m6-nas-a-'));
  nasB = await mkdtemp(join(tmpdir(), 'zelkova-m6-nas-b-'));
}, 60_000);

afterEach(async () => {
  await t?.close();
  t = undefined;
  beforeWrite = null;
});

afterAll(async () => {
  await crmDb?.close();
  await kms?.close();
  for (const path of [dir, nasA, nasB]) if (path !== undefined) await rm(path, { recursive: true, force: true });
});

describe('milestone 6 scenario: running for a customer', () => {
  it('step 1: the instance of arrangement A starts with the master key in a key service, and its health checks pass', async () => {
    const options = appModuleOptions(FileSystemAdapter.configure({ mount: nasA }));
    @ZelkovaModule({
      ...options,
      adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) },
      models: { ...options.models, default: ScriptedModel.configure({ turns: [], onRequest: () => {} }) },
    })
    class CustomerModule {}

    const instance = await startTestInstance(CustomerModule, {
      cwd: dir,
      consoleRoot: null,
      // No model call runs in this step, so the self-hosted model has an address that answers nothing.
      env: { ZELKOVA__APP__PRIVATE_MODEL__BASE_URL: 'http://127.0.0.1:9/v1', ZELKOVA__APP__PRIVATE_MODEL__MODEL: 'llama3.1' },
      masterKeyProvider: createGcpKmsKeyProvider({ keyRef: KEY, endpoint: kms.endpoint, auth: { getAccessToken: async () => FAKE_TOKEN } }),
    });
    try {
      // The load balancer checks /readyz, and the platform checks /healthz.
      const live = await fetch(`${instance.url}/healthz`);
      expect(live.status).toBe(200);
      const ready = await fetch(`${instance.url}/readyz`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ status: 'ready', checks: { store: 'ok', migrations: 'ok' } });

      // The key service wraps each data key. The System page shows the provider, not the key.
      const info = await instance.app.modules()!.store.info();
      expect(info.masterKeyProvider).toBe('gcp-kms');
      expect(kms.log.some((call) => call.method === 'encrypt')).toBe(true);
    } finally {
      await instance.close();
    }
  });

  it('step 2: a run waits for the approval through a restart, and finishes after its instance is lost in the save step', async () => {
    t = await deployment(nasA);
    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' }, { as: ALICE });
    expect(run.status).toBe('waiting');

    // A rolling restart replaces the instance while the run waits. The run waits again at the same wait.
    const waitId = run.wait?.id;
    await run.restart();
    expect(run.status).toBe('waiting');
    expect(run.wait?.id).toBe(waitId);

    // Bob approves. The instance is lost during the third step, before the write to the NAS.
    const module = t;
    beforeWrite = () => module.run(run.id).restart();
    await run.approve({ as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'published', path: 'monthly/kr/2026-11.md' });
    expect(await readFile(join(nasA, 'monthly', 'kr', '2026-11.md'), 'utf8')).toBe(DRAFT);
    // Steps one and two ran once each. The save step ran again after the recovery.
    expect(t.stepCalls(run)).toEqual([
      { step: 'load-sales', calls: 1 },
      { step: 'save-report', calls: 2 },
    ]);
    expect(t.modelCalls(run)).toHaveLength(1);
  });

  it('step 3: the same application on the office server of arrangement B is a deployment of its own', async () => {
    t = await deployment(nasB);
    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'us' }, { as: ALICE });
    await run.approve({ as: BOB });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ status: 'published', path: 'monthly/us/2026-11.md' });
    // The report stays on the office server of its own organization.
    expect(await readdir(join(nasB, 'monthly'))).toEqual(['us']);
    expect(existsSync(join(nasA, 'monthly', 'us'))).toBe(false);
  });
});
