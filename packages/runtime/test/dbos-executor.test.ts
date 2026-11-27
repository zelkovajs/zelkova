import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '@zelkovajs/contracts';
import type { RunId } from '@zelkovajs/contracts';

import {
  DBOS_APPLICATION_NAME,
  DBOS_APPLICATION_VERSION,
  IDEMPOTENCY_SECRET,
  RUNTIME_MODULE,
  dbosExecutor,
  dbosRuntimeContribution,
} from '../src/index.js';
import type { DbosApi, DbosConfigUsed, DbosRunInput, RunStatus } from '../src/index.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

/**
 * A fake of the static DBOS class. DBOS does not run on PGlite (decision 0001), so
 * this fake shows only that the executor calls DBOS as SPECS.md states. It runs each
 * started workflow at once in this process and saves each step value by name.
 */
class FakeDbos implements DbosApi {
  config: DbosConfigUsed | undefined;
  launched = false;
  shutdowns = 0;
  workflows = new Map<string, (input: DbosRunInput) => Promise<void>>();
  queues: Array<{ name: string; options: { workerConcurrency: number; globalConcurrency?: number } }> = [];
  started: Array<{ workflowID: string; queueName: string; input: DbosRunInput }> = [];
  steps: Array<{ workflowID: string; name: string; retriesAllowed: boolean; output: unknown }> = [];
  sleeps: number[] = [];
  migrated: string[] = [];
  runs: Promise<void>[] = [];
  private current: string | undefined;

  setConfig(config: DbosConfigUsed): void {
    this.config = config;
  }
  async launch(): Promise<void> {
    this.launched = true;
  }
  async shutdown(): Promise<void> {
    this.shutdowns += 1;
  }
  registerWorkflow(fn: (input: DbosRunInput) => Promise<void>, config: { name: string }) {
    if (this.launched) throw new Error('DBOS registers a workflow only before the launch.');
    this.workflows.set(config.name, fn);
    return fn;
  }
  async registerQueue(name: string, options: { workerConcurrency: number; globalConcurrency?: number }) {
    if (!this.launched) throw new Error('The executor registers each queue after the launch.');
    this.queues.push({ name, options });
  }
  startWorkflow(fn: (input: DbosRunInput) => Promise<void>, params: { workflowID: string; queueName: string }) {
    return async (input: DbosRunInput) => {
      if (this.started.some((s) => s.workflowID === params.workflowID)) return;
      this.started.push({ ...params, input });
      this.runs.push(
        (async () => {
          await Promise.resolve();
          this.current = params.workflowID;
          await fn(input);
        })(),
      );
    };
  }
  async runStep<T>(fn: () => Promise<T>, config: { name: string; retriesAllowed: false }): Promise<T> {
    const output = await fn();
    this.steps.push({ workflowID: this.current!, name: config.name, retriesAllowed: config.retriesAllowed, output });
    return output;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
  }
  async migrate(url: string): Promise<void> {
    this.migrated.push(url);
  }
}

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
