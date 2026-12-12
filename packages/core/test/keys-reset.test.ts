import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fakeKeyProvider } from '@zelkovajs/adapter-kit/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MIGRATE_ACTOR, ZelkovaError, createIdGenerator, systemClock } from '../src/contracts/index.js';
import type { AccountId, RequestId, RunId, WaitId } from '../src/contracts/index.js';
import { Zelkova, loadConfig, resetApplication, rewrapApplication } from '../src/index.js';
import type { StartedApplication } from '../src/index.js';
import { exportSecretsApplication } from '../src/bootstrap.js';
import { encContext } from '../src/runtime/records.js';
import { waitEncContext } from '../src/runtime/waits.js';
import type { EngineStep } from '../src/runtime/executor.js';
import { envMasterKeyProvider } from '../src/store/index.js';
import type { MasterKeyProvider } from '../src/store/index.js';
import { AppModule, BASE_CONFIG, configFile, migrated, newDatabase, newProject, testOptions } from './support/app.js';
import type { Database, Project, TestEngine } from './support/app.js';

const ids = createIdGenerator(systemClock);
const HOOK_TIMEOUT_MS = 30_000;

let db: Database;
let made: Project;
const apps: StartedApplication[] = [];

beforeEach(async () => {
  db = await newDatabase();
  made = await newProject({ 'zelkova.config.ts': configFile(BASE_CONFIG) });
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  await made.remove();
  await db.close();
}, HOOK_TIMEOUT_MS);

/**
 * Starts the application with the master key. The in-memory engine of a new instance
 * starts empty. DBOS keeps the steps in the database, so `oldSteps` gives the steps of
 * an earlier instance to this one.
 */
async function startWith(key: MasterKeyProvider, engine?: TestEngine, oldSteps?: Map<string, EngineStep[]>): Promise<StartedApplication> {
  const options = testOptions({ ...db, masterKeyProvider: key }, made.dir, {}, engine);
  const executor = options.executor!;
  if (oldSteps !== undefined) {
    options.executor = (deps) => async (host) => {
      const inner = await executor(deps)(host);
      return { ...inner, steps: async (runId) => oldSteps.get(runId) ?? (await inner.steps!(runId)) };
    };
  }
  const app = await Zelkova.create(AppModule, options);
  try {
    await app.start();
  } catch (error) {
    await app.stop().catch(() => {});
    throw error;
  }
  apps.push(app);
  return app;
}

async function stop(app: StartedApplication): Promise<void> {
  apps.splice(apps.indexOf(app), 1);
  await app.stop();
}

/** The call of `zelkova keys reset` with the master key. */
async function reset(key: MasterKeyProvider, confirm: boolean, providerFor?: Parameters<typeof resetApplication>[0]['providerFor']) {
  return resetApplication({
    config: await loadConfig({ cwd: made.dir, env: {} }),
    access: { connection: db.connection, masterKeyProvider: key, databaseUrl: null },
    confirm,
    env: {},
    ...(providerFor !== undefined ? { providerFor } : {}),
  });
}

const rows = async (query: string, params: unknown[] = []) => (await db.pg.query<Record<string, unknown>>(query, params)).rows;

describe('zelkova keys reset', () => {
  it('lets an instance start with a new master key, keeps the plain records, and gives a clear error for a lost value', async () => {
    await migrated(db, made.dir);
    const engine: TestEngine = { memory: null, maxRunning: null };
    const first = await startWith(db.masterKeyProvider, engine);
    const modules = first.modules()!;
    const alice = ids('acc') as AccountId;
    await db.pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'owner')`,
      [alice],
    );
    await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
    const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
    const submit = (on: typeof modules) =>
      on.access.scope(() =>
        on.runtime.router.submit({
          requestId: ids('req') as RequestId,
          receivedAt: new Date().toISOString(),
          trigger: 'api',
          caller,
          workflow: 'monthly-sales-report',
          input: { month: '2026-11' },
        }),
      );
    const { run } = await submit(modules);
    await engine.memory!.idle();
    const schedule = await modules.access.scope(() =>
      modules.scheduler.admin.create(caller, {
        name: 'nightly',
        workflow: 'monthly-sales-report',
        input: { month: '2026-11' },
        when: { cron: '0 7 * * *' },
        runAs: alice,
      }),
    );
    // An unfinished run: a copy of the finished run, in the status `waiting`.
    const waiting = ids('run') as RunId;
    await db.pg.exec(`create temp table copied as select * from runs where id = '${run.id}'`);
    await db.pg.query(`update copied set id = $1, status = 'waiting', finished_at = null, purge_after = null, result_enc = null`, [waiting]);
    await db.pg.exec(`insert into runs select * from copied; drop table copied`);
    // A failed run: a copy of the finished run, with an error message.
    const failed = ids('run') as RunId;
    const messageEnc = await modules.store.crypto.encrypt('The source is gone.', { table: 'runs', column: 'error_message_enc', rowId: failed });
    await db.pg.exec(`create temp table copied as select * from runs where id = '${run.id}'`);
    await db.pg.query(
      `update copied set id = $1, status = 'failed', result_enc = null, error_code = 'non_retryable', error_step = 'fetch', error_message_enc = $2`,
      [failed, messageEnc],
    );
    await db.pg.exec(`insert into runs select * from copied; drop table copied`);
    // The steps of the finished run, and the question of a wait, with the old data key (#710).
    const oldSteps = new Map([[run.id as string, engine.memory!.saved(run.id)!.steps]]);
    const askedId = ids('wait') as WaitId;
    const questionEnc = await modules.store.crypto.encrypt('Send the report?', waitEncContext('question_enc', askedId));
    await stop(first);

    // The master key is lost. The new `env` key has a different fingerprint, so the command cannot try the old key.
    const lostKey = db.masterKeyProvider;
    const newKey = envMasterKeyProvider(randomBytes(32));
    await expect(startWith(newKey)).rejects.toThrow(/Use the same master key/);

    // Without the confirmation, the command changes nothing.
    const dataKeysBefore = await rows('select id, lost_at, retired_at from data_keys order by id');
    const dry = await reset(newKey, false);
    expect(dry).toMatchObject({ changed: false, runs: [waiting], newDataKey: null, outboxItems: 0 });
    expect(dry.lost).toEqual([
      expect.objectContaining({ id: dataKeysBefore[0]!['id'], masterKeyProvider: 'env', masterKeyRef: lostKey.keyRef }),
    ]);
    expect(dry.internalKeys).toEqual(['identity.auth-secret', 'runtime.idempotency-key']);
    expect(await rows('select id, lost_at, retired_at from data_keys order by id')).toEqual(dataKeysBefore);

    const done = await reset(newKey, true);
    expect(done).toMatchObject({ changed: true, runs: [waiting], internalKeys: ['identity.auth-secret', 'runtime.idempotency-key'] });
    expect(done.newDataKey).toMatch(/^dk_/);
    const keys = await rows('select id, master_key_ref, lost_at, retired_at from data_keys order by id');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatchObject({ id: dataKeysBefore[0]!['id'], lost_at: expect.any(Date), retired_at: expect.any(Date) });
    expect(keys[1]).toMatchObject({ id: done.newDataKey, master_key_ref: newKey.keyRef, lost_at: null, retired_at: null });
    expect(await rows(`select account_id, meta from logs where meta->>'action' = 'keys.reset'`)).toEqual([
      {
        account_id: MIGRATE_ACTOR,
        meta: {
          action: 'keys.reset',
          lostDataKeys: 1,
          newDataKey: done.newDataKey,
          masterKeyProvider: 'env',
          masterKeyRef: newKey.keyRef,
          internalKeys: 2,
          cancelledRuns: 1,
          outboxItems: 0,
        },
      },
    ]);

    // An instance starts with the new master key, and the plain records stay.
    const second = await startWith(newKey, engine, oldSteps);
    const after = second.modules()!;
    expect(await rows('select email, system_role from accounts where id = $1', [alice])).toEqual([{ email: 'alice@example.com', system_role: 'owner' }]);
    expect(await rows('select role from role_assignments where account_id = $1', [alice])).toEqual([{ role: 'analyst' }]);
    expect(await rows('select status, cancel_reason from runs where id = $1', [run.id])).toEqual([{ status: 'succeeded', cancel_reason: null }]);
    expect(await rows('select status, cancel_reason from runs where id = $1', [waiting])).toEqual([{ status: 'cancelled', cancel_reason: 'keys-reset' }]);
    expect(await rows('select name, cron from schedules where id = $1', [schedule.id])).toEqual([{ name: 'nightly', cron: '0 7 * * *' }]);

    // A view shows the plain fields of a record with a lost value, and names the lost field (#683).
    const scope = <T>(fn: () => Promise<T>): Promise<T> => after.access.scope(fn);
    const oldRun = await scope(() => after.runtime.runs.get(caller, run.id));
    expect(oldRun).toMatchObject({ id: run.id, status: 'succeeded', lost: ['result'] });
    expect(oldRun).not.toHaveProperty('result');
    const { items } = await scope(() => after.runtime.runs.list(caller, {}));
    expect(items.map((item) => [item.id, item.status, item.lost])).toEqual(
      expect.arrayContaining([
        [run.id, 'succeeded', ['result']],
        [failed, 'failed', ['error.message']],
        [waiting, 'cancelled', undefined],
      ]),
    );
    expect(items.find((item) => item.id === failed)?.error).toEqual({ code: 'non_retryable', step: 'fetch', message: '' });

    // The steps of the old run show each step with no result, and name the lost result (#710).
    const steps = await scope(() => after.runtime.runs.steps(caller, run.id));
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      expect(step).toMatchObject({ status: 'completed', lost: ['result'] });
      expect(step).not.toHaveProperty('result');
    }

    // A partial loss: a waiting run with a readable input and a lost question (#710).
    const asked = ids('run') as RunId;
    const inputEnc = await after.store.crypto.encrypt({ month: '2026-11' }, encContext('input_enc', asked));
    await db.pg.exec(`create temp table copied as select * from runs where id = '${waiting}'`);
    await db.pg.query(`update copied set id = $1, status = 'waiting', cancel_reason = null, finished_at = null, purge_after = null, input_enc = $2`, [asked, inputEnc]);
    await db.pg.exec(`insert into runs select * from copied; drop table copied`);
    await db.pg.query(
      `insert into run_waits (id, run_id, name, status, question_enc, answer_schema, answerable_by) values ($1, $2, 'approve', 'open', $3, $4, $5)`,
      [askedId, asked, questionEnc, JSON.stringify({ type: 'boolean' }), JSON.stringify({ starter: true })],
    );
    const waitingView = await scope(() => after.runtime.runs.get(caller, asked));
    expect(waitingView).toMatchObject({
      status: 'waiting',
      lost: ['wait.question'],
      wait: { id: askedId, name: 'approve', question: '', answerSchema: { type: 'boolean' }, mayAnswer: true },
    });
    const inbox = await scope(() => after.runtime.runs.list(caller, { waiting: 'mine' }));
    expect(inbox.items.map((item) => [item.id, item.lost, item.wait?.question])).toEqual([[asked, ['wait.question'], '']]);

    // A read of a lost value in the store still gives a clear error.
    const [stored] = await rows('select result_enc from runs where id = $1', [run.id]);
    const read = await after.store.crypto
      .decrypt(stored!['result_enc'] as Buffer, { table: 'runs', column: 'result_enc', rowId: run.id })
      .catch((error: unknown) => error);
    expect(read).toMatchObject({
      code: 'non_retryable',
      details: { table: 'runs', column: 'result_enc', rowId: run.id, reason: 'data_key_lost' },
    });
    expect((read as Error).message).toContain('zelkova keys reset marked the data key lost');

    // The schedule list shows the schedule with no input. A change needs a new input (#683).
    const schedules = after.scheduler.admin;
    expect(await scope(() => schedules.list(caller))).toEqual([expect.objectContaining({ id: schedule.id, name: 'nightly', input: null, lost: ['input'] })]);
    await expect(scope(() => schedules.update(caller, schedule.id, { enabled: false }))).rejects.toMatchObject({
      code: 'invalid_input',
      details: { field: 'input', reason: 'data_key_lost' },
    });
    expect(await rows('select enabled from schedules where id = $1', [schedule.id])).toEqual([{ enabled: true }]);
    const updated = await scope(() => schedules.update(caller, schedule.id, { input: { month: '2026-12' }, enabled: false }));
    expect(updated).toMatchObject({ input: { month: '2026-12' }, enabled: false });
    expect(updated).not.toHaveProperty('lost');
    expect(await scope(() => schedules.get(caller, schedule.id))).toMatchObject({ input: { month: '2026-12' } });

    // A new run encrypts with the new data key.
    const { run: next } = await submit(after);
    await engine.memory!.idle();
    expect((await after.access.scope(() => after.runtime.runs.get(caller, next.id))).status).toBe('succeeded');

    // A second reset finds no lost data key.
    await stop(second);
    await expect(reset(newKey, true)).rejects.toThrow(/No data key is lost/);
    // A rewrap skips the lost data key.
    const later = envMasterKeyProvider(randomBytes(32));
    const rewrapped = await rewrapApplication({ access: { connection: db.connection, masterKeyProvider: newKey, databaseUrl: null }, newMasterKeyProvider: later, env: {}, out: () => {} });
    expect(rewrapped.rewrapped).toEqual([done.newDataKey]);
    await startWith(later);
  });

  it('system store acceptance 37: a value of the database store is lost after the reset, export skips it, and a new put replaces it', async () => {
    await migrated(db, made.dir);
    const first = await startWith(db.masterKeyProvider);
    const alice = ids('acc') as AccountId;
    await db.pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'owner')`,
      [alice],
    );
    await first.modules()!.store.secrets.put('connection.crm-db', 'connection', { value: 'old-password' }, alice);
    await stop(first);

    // The master key is lost.
    const newKey = envMasterKeyProvider(randomBytes(32));
    await reset(newKey, true);
    const second = await startWith(newKey);
    const store = second.modules()!.store;
    await expect(store.secrets.use('connection.crm-db')).rejects.toMatchObject({
      code: 'source_unavailable',
      details: { reason: 'data_key_lost' },
    });
    expect((await store.secrets.list())[0]).toMatchObject({
      name: 'connection.crm-db',
      hasValue: false,
      lastRead: { code: 'non_retryable', reason: 'data_key_lost' },
    });

    // zelkova secrets export skips the lost value, and names it.
    const dir = await mkdtemp(join(tmpdir(), 'zelkova-export-'));
    try {
      const exported = await exportSecretsApplication({
        config: await loadConfig({ cwd: made.dir, env: {} }),
        access: { connection: db.connection, masterKeyProvider: newKey, databaseUrl: null },
        env: {},
        file: join(dir, 'secrets.jsonl'),
      });
      expect(exported).toEqual({ names: [], skipped: ['connection.crm-db'] });
      expect(await readFile(join(dir, 'secrets.jsonl'), 'utf8')).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    await store.secrets.put('connection.crm-db', 'connection', { value: 'new-password' }, alice);
    expect(await store.secrets.use('connection.crm-db')).toBe('new-password');
  });

  it('keeps each data key that the master key still unwraps, and zelkova migrate runs after the reset', async () => {
    const provider = fakeKeyProvider({ keyRef: 'projects/p/keys/k' });
    db = { ...db, masterKeyProvider: provider };
    await migrated(db, made.dir);
    await stop(await startWith(provider));
    // A rotation: a second data key is active, and the first one encrypts the internal keys.
    const [first] = await rows('select id, wrapped_key from data_keys');
    await db.pg.query('update data_keys set retired_at = now()');
    await db.pg.query(`insert into data_keys (id, wrapped_key, master_key_provider, master_key_ref) values ('dk_zzsecond', $1, 'fake', $2)`, [
      await provider.wrap(randomBytes(32)),
      provider.keyRef,
    ]);
    // A row of the table secrets of v0.8.0 that the first data key encrypts.
    await db.pg.query(`insert into secrets (name, kind, value_enc, updated_by) select name, 'internal', key_enc, $1 from internal_keys`, [MIGRATE_ACTOR]);
    // The key version of the first data key is destroyed. The key service refuses it for good.
    const destroyed: MasterKeyProvider = {
      ...provider,
      unwrap: (wrapped) =>
        wrapped.equals(first!['wrapped_key'] as Buffer)
          ? Promise.reject(new ZelkovaError('non_retryable', 'Google Cloud KMS decrypt failed: FAILED_PRECONDITION'))
          : provider.unwrap(wrapped),
    };
    await expect(startWith(destroyed)).rejects.toThrow(/FAILED_PRECONDITION/);

    const done = await reset(destroyed, true);
    expect(done).toMatchObject({ changed: true, newDataKey: null, internalKeys: ['identity.auth-secret', 'runtime.idempotency-key'] });
    expect(done.lost.map((key) => key.id)).toEqual([first!['id']]);
    expect(await rows('select id, lost_at is not null as lost, retired_at is null as active from data_keys order by id')).toEqual([
      { id: first!['id'], lost: true, active: false },
      { id: 'dk_zzsecond', lost: false, active: true },
    ]);

    // zelkova migrate skips the lost row of secrets, because internal_keys holds the name.
    db = { ...db, masterKeyProvider: destroyed };
    await migrated(db, made.dir);
    const app = await startWith(destroyed);
    expect(await app.modules()!.store.internalKeys.use('identity.auth-secret')).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('changes nothing while an instance runs, or while a master key still unwraps a data key', async () => {
    await migrated(db, made.dir);
    const app = await startWith(db.masterKeyProvider);
    const newKey = envMasterKeyProvider(randomBytes(32));
    await expect(reset(newKey, true)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'instance_running' } });
    await stop(app);

    await expect(reset(db.masterKeyProvider, true)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'nothing_lost' } });
    expect(await rows('select id from data_keys where lost_at is not null')).toEqual([]);
  });

  it('changes nothing while the key service does not answer, or while the old master key still works', async () => {
    const old = fakeKeyProvider({ keyRef: 'projects/p/keys/old' });
    db = { ...db, masterKeyProvider: old };
    await migrated(db, made.dir);
    await stop(await startWith(old));
    const newKey = envMasterKeyProvider(randomBytes(32));

    const unreachable = fakeKeyProvider({ keyRef: 'projects/p/keys/old' });
    unreachable.reachable = false;
    await expect(reset(newKey, true, async () => unreachable)).rejects.toMatchObject({ code: 'source_unavailable' });
    await expect(reset(newKey, true, async () => old)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'data_key_usable' } });
    // The given master key must work, or the command changes nothing.
    const broken = fakeKeyProvider();
    broken.reachable = false;
    await expect(reset(broken, true)).rejects.toThrow(/cannot wrap and unwrap a new data key/);
    expect(await rows('select id from data_keys where lost_at is not null')).toEqual([]);

    // A data key that its key service refuses for good is lost.
    const refused: MasterKeyProvider = {
      ...old,
      unwrap: () => Promise.reject(new ZelkovaError('permission_denied', 'Google Cloud KMS decrypt failed: PERMISSION_DENIED')),
    };
    const report = await reset(newKey, false, async () => refused);
    expect(report.lost).toEqual([expect.objectContaining({ masterKeyProvider: 'fake', masterKeyRef: 'projects/p/keys/old' })]);
  });
});
