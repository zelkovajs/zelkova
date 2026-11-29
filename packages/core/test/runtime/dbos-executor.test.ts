import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';

import {
  DBOS_APPLICATION_NAME,
  DBOS_APPLICATION_VERSION,
  IDEMPOTENCY_SECRET,
  RUNTIME_MODULE,
  dbosExecutor,
  dbosRuntimeContribution,
} from '../../src/runtime/index.js';
import type { RunStatus } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe('dbosExecutor', () => {
  it('starts DBOS with the instance ID, a fixed version, no migrations, and one queue for each workflow', async () => {
    const dbos = new FakeDbos();
    harness = await newHarness({
      settings: { maxRunning: 4 },
      executor: dbosExecutor({ instanceId: 'host-1-abcd1234', databaseUrl: 'postgres://db/zelkova', dbos }),
    });

    expect(dbos.config).toEqual({
      name: DBOS_APPLICATION_NAME,
      systemDatabaseUrl: 'postgres://db/zelkova',
      executorID: 'host-1-abcd1234',
      applicationVersion: DBOS_APPLICATION_VERSION,
      runMigrations: false,
      listenQueues: ['monthly-sales-report@2', 'crm-export@1'],
    });
    expect([...dbos.workflows.keys()]).toEqual(['monthly-sales-report@2', 'crm-export@1']);
    expect(dbos.queues).toEqual([
      { name: 'monthly-sales-report@2', options: { workerConcurrency: 4 } },
      { name: 'crm-export@1', options: { workerConcurrency: 4 } },
    ]);

    await harness.close();
    harness = undefined;
    expect(dbos.shutdowns).toBe(1);
  });

  it('enqueues the run on its queue with the run ID only, and saves each step without DBOS retries', async () => {
    const dbos = new FakeDbos();
    const h = (harness = await newHarness({
      executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }),
    }));
    const { run } = await h.access.scope(() =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10', note: 'MARKER-db' })),
    );
    await Promise.all(dbos.runs);

    expect(dbos.started).toEqual([{ workflowID: run.id, queueName: 'monthly-sales-report@2', input: { runId: run.id } }]);
    expect(dbos.steps.map((s) => [s.name, s.retriesAllowed])).toEqual([
      ['$start', false],
      ['draft#1', false],
      ['$finish', false],
    ]);
    expect(JSON.stringify(dbos.steps)).not.toContain('MARKER-db');
    expect(JSON.stringify(dbos.steps)).not.toContain('2026-10');
    const status: RunStatus | undefined = (await h.runtime.records.read(run.id as RunId))?.status;
    expect(status).toBe('succeeded');
  });

  it('stops DBOS if a queue does not register', async () => {
    const dbos = new FakeDbos();
    dbos.registerQueue = async () => {
      throw new ZelkovaError('source_unavailable', 'The database is down.');
    };
    await expect(
      newHarness({ executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) }),
    ).rejects.toThrow('The database is down.');
    expect(dbos.shutdowns).toBe(1);
  });

  it('migrates the DBOS tables in the upgrade hook of the runtime', async () => {
    const dbos = new FakeDbos();
    const contribution = dbosRuntimeContribution({ databaseUrl: 'postgres://db/zelkova', dbos });
    expect(contribution.module).toBe(RUNTIME_MODULE);
    const put: string[] = [];
    const secrets = {
      use: () => Promise.reject(new ZelkovaError('not_found', 'The secret does not exist.')),
      put: async (name: string) => {
        put.push(name);
      },
    };
    await contribution.upgrade!({ secrets } as never);
    expect(put).toEqual([IDEMPOTENCY_SECRET]);
    expect(dbos.migrated).toEqual(['postgres://db/zelkova']);
  });
});
