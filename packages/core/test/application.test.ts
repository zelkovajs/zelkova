import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { fakeKeyProvider } from '@zelkovajs/adapter-kit/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { MIGRATE_ACTOR, createIdGenerator, systemClock } from '../src/contracts/index.js';
import type { RequestId } from '../src/contracts/index.js';

import { LlmClient, StartupError, Workflow, Zelkova, ZelkovaModule } from '../src/index.js';
import type { StartedApplication } from '../src/index.js';
import { devMode } from '../src/application.js';
import {
  AppModule,
  BASE_CONFIG,
  CrmContext,
  adapters,
  configFile,
  migrated,
  newDatabase,
  newProject,
  opened,
  testOptions,
  tools,
} from './support/app.js';
import type { Database, Project, TestEngine } from './support/app.js';

const ids = createIdGenerator(systemClock);

let db: Database;
const projects: Project[] = [];
const apps: StartedApplication[] = [];

async function project(config: unknown, name = 'zelkova.config.ts'): Promise<Project> {
  const made = await newProject({ [name]: configFile(config) });
  projects.push(made);
  return made;
}

/** The startup error of a promise that must reject. */
async function startupError(promise: Promise<unknown>): Promise<StartupError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(StartupError);
  return error as StartupError;
}

// PGlite starts in the hook, which takes several seconds on a busy machine.
const HOOK_TIMEOUT_MS = 30_000;

beforeEach(async () => {
  db = await newDatabase();
  opened.length = 0;
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const made of projects.splice(0)) await made.remove();
  await db.close();
}, HOOK_TIMEOUT_MS);

describe('the application', () => {
  it('starts every module and runs a workflow with an injected provider, a tool and an adapter', async () => {
    const { dir } = await project(BASE_CONFIG);
    await migrated(db, dir);
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await Zelkova.create(AppModule, testOptions(db, dir, {}, engine));
    apps.push(app);
    await app.start();
    const modules = app.modules()!;

    const alice = ids('acc');
    await db.pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
      [alice],
    );
    await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
    const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
    const { run } = await modules.access.scope(() =>
      modules.runtime.router.submit({
        requestId: ids('req') as RequestId,
        receivedAt: new Date().toISOString(),
        trigger: 'api',
        caller,
        workflow: 'monthly-sales-report',
        input: { month: '2026-11' },
      }),
    );
    await engine.memory!.idle();
    const view = await modules.access.scope(() => modules.runtime.runs.get(caller, run.id));
    expect(view.status).toBe('succeeded');
    expect(view.result).toEqual({ text: 'report: {"host":"crm-db.internal","input":{"month":"2026-11"}}' });

    // The application gives the logger its reader, so the starter reads the logs of the run.
    await modules.logger.flush();
    const logs = await modules.access.scope(() => modules.logger.query(caller, { runId: run.id }));
    expect(logs.items.length).toBeGreaterThan(0);
    expect(logs.items.every((item) => item.runId === run.id)).toBe(true);

    const ready = await modules.server.fastify.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
  });

  it('system store acceptance 33: with ZELKOVA_SECRET_STORE unset and NODE_ENV=production, the instance starts with the database store', async () => {
    const { dir } = await project(BASE_CONFIG);
    db = { ...db, masterKeyProvider: fakeKeyProvider() };
    await migrated(db, dir);
    const app = await Zelkova.create(AppModule, testOptions(db, dir, { NODE_ENV: 'production' }));
    apps.push(app);
    await app.start();
    const { store } = app.modules()!;
    // `GET /v1/admin/secrets` gives this status as `store`.
    expect(store.secretStoreStatus()).toMatchObject({ id: 'database', state: 'ok' });
    expect((await store.health()).checks['secretStore']).toBe('ok');
  });

  it('system store acceptance 23: with ZELKOVA_SECRET_STORE=env and NODE_ENV=production, the instance exits before it opens the store', async () => {
    const { dir } = await project(BASE_CONFIG);
    const failure = await Zelkova.create(AppModule, {
      ...testOptions({ ...db, masterKeyProvider: fakeKeyProvider() }, dir, { NODE_ENV: 'production', ZELKOVA_SECRET_STORE: 'env' }),
    }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(StartupError);
    expect((failure as StartupError).step).toBe(1);
    expect((failure as Error).message).toContain('ZELKOVA_SECRET_STORE');
    // The instance did not open the store, so the database has no table.
    expect((await db.pg.query(`select to_regclass('schema_migrations') as t`)).rows).toEqual([{ t: null }]);
  });

  it('system store acceptance 14 and 17: while the key service is down, a run completes, and /readyz answers 200', async () => {
    const { dir } = await project(BASE_CONFIG);
    const provider = fakeKeyProvider();
    db = { ...db, masterKeyProvider: provider };
    await migrated(db, dir);
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await Zelkova.create(AppModule, testOptions(db, dir, {}, engine));
    apps.push(app);
    await app.start();
    const modules = app.modules()!;
    provider.reachable = false;

    const alice = ids('acc');
    await db.pg.query(
      `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
      [alice],
    );
    await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
    const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
    const { run } = await modules.access.scope(() =>
      modules.runtime.router.submit({
        requestId: ids('req') as RequestId,
        receivedAt: new Date().toISOString(),
        trigger: 'api',
        caller,
        workflow: 'monthly-sales-report',
        input: { month: '2026-12' },
      }),
    );
    await engine.memory!.idle();
    expect((await modules.access.scope(() => modules.runtime.runs.get(caller, run.id))).status).toBe('succeeded');

    expect(await modules.store.health()).toMatchObject({ ok: true, checks: { masterKey: 'unavailable' } });
    const ready = await modules.server.fastify.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
  });

  it('acceptance 1: a ZELKOVA__ variable wins over the file, and the configuration records the source', async () => {
    const { dir } = await project({ ...BASE_CONFIG, runtime: { maxRunning: 20 } });
    await migrated(db, dir);
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await Zelkova.create(AppModule, testOptions(db, dir, { ZELKOVA__RUNTIME__MAX_RUNNING: '5' }, engine));
    apps.push(app);
    await app.start();

    expect(engine.maxRunning).toBe(5);
    expect(app.config.get('runtime.maxRunning')).toBe(5);
    expect(app.config.source('runtime.maxRunning')).toEqual({ kind: 'env', variable: 'ZELKOVA__RUNTIME__MAX_RUNNING' });
    expect(app.config.source('server.publicUrl')).toEqual({ kind: 'file', file: `${dir}/zelkova.config.ts` });
    expect(app.config.source('logs.batchSize')).toEqual({ kind: 'default' });
  });

  it('acceptance 2: a misspelt setting stops startup with the exit code 2 and names the key', async () => {
    const { dir } = await project({ ...BASE_CONFIG, runtime: { maxRuning: 20 } });
    const error = await startupError(Zelkova.create(AppModule, testOptions(db, dir)));
    expect(error.exitCode).toBe(2);
    expect(error.step).toBe(1);
    expect(error.problems).toEqual(['The setting runtime.maxRuning is not known. Check the name for a typo.']);
  });

  it('stops at step 1 for a database URL that DBOS refuses, and names the socket form that works', async () => {
    const { dir } = await project(BASE_CONFIG);
    const env = { ZELKOVA_DATABASE_URL: 'postgresql:///db?host=/var/run/postgresql', ZELKOVA_MASTER_KEY: Buffer.alloc(32, 1).toString('base64') };
    // Without a master key provider, startup reads the bootstrap variables.
    const options = testOptions(db, dir, env);
    delete options.masterKeyProvider;
    const error = await startupError(Zelkova.create(AppModule, options));
    expect(error.step).toBe(1);
    expect(error.exitCode).toBe(2);
    expect(error.problems[0]).toContain('ZELKOVA_DATABASE_URL has no user name and no host name.');
    expect(error.problems[0]).toContain('postgresql://<user>@localhost/<database>?host=/var/run/postgresql');
    expect(error.cause).toMatchObject({ code: 'invalid_input' });
  });

  it('acceptance 2: a misspelt ZELKOVA__ variable also stops startup', async () => {
    const { dir } = await project(BASE_CONFIG);
    const error = await startupError(Zelkova.create(AppModule, testOptions(db, dir, { ZELKOVA__RUNTIME__MAX_RUNING: '5' })));
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('ZELKOVA__RUNTIME__MAX_RUNING');
  });

  it('acceptance 4: a workflow that asks for a data context stops startup, and the error names the workflow', async () => {
    @Workflow({ name: 'nosy-report', description: 'Reads data directly.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class NosyReport {
      constructor(readonly crm: CrmContext) {}
      async run(): Promise<unknown> {
        return null;
      }
    }
    @ZelkovaModule({
      workflows: [NosyReport],
      tools,
      roles: { analyst: ['reports:run', 'crm:read'] },
      contexts: [CrmContext],
      adapters,
    })
    class NosyModule {}

    const { dir } = await project(BASE_CONFIG);
    const error = await startupError(Zelkova.create(NosyModule, testOptions(db, dir)));
    expect(error.exitCode).toBe(2);
    expect(error.problems).toEqual([
      'The workflow "nosy-report" (class NosyReport) asks for the data context CrmContext in constructor parameter 0. ' +
        'A workflow may inject only LlmClient and providers.',
    ]);
  });

  it('acceptance 5: one application module connects to the host of each environment', async () => {
    const made = await newProject({
      'staging.config.ts': configFile({ ...BASE_CONFIG, app: { crm: { host: 'crm-staging.internal' } } }),
      'production.config.ts': configFile({ ...BASE_CONFIG, app: { crm: { host: 'crm-prod.internal' } } }),
    });
    projects.push(made);
    await migrated(db, made.dir, { ZELKOVA_CONFIG: 'staging.config.ts' });
    for (const file of ['staging.config.ts', 'production.config.ts']) {
      const app = await Zelkova.create(AppModule, testOptions(db, made.dir, { ZELKOVA_CONFIG: file }));
      await app.start();
      await app.stop();
    }
    expect(opened).toEqual(['crm-staging.internal', 'crm-prod.internal']);
  });

  it('acceptance 5: a setting that the configuration does not set stops startup and names the adapter', async () => {
    const { dir } = await project({ server: BASE_CONFIG.server });
    const error = await startupError(Zelkova.create(AppModule, testOptions(db, dir)));
    expect(error.exitCode).toBe(2);
    expect(error.problems).toContain('The adapter "crm-db" asks for setting(\'app.crm.host\'), which the configuration does not set.');
  });

  it('acceptance 6: pending migrations stop startup at step 4, before any adapter opens', async () => {
    const { dir } = await project(BASE_CONFIG);
    const app = await Zelkova.create(AppModule, testOptions(db, dir));
    const error = await startupError(app.start());
    expect(error.step).toBe(4);
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain('Run zelkova migrate');
    expect(opened).toEqual([]);
  });

  it('refuses to start while the system store lacks an application migration, and a bad ID stops step 2 (#800)', async () => {
    const migration = { id: '209901010000_app_notes', sql: ['create table app_notes (id text primary key)'] };
    @ZelkovaModule({ migrations: [migration] })
    class MigratedModule {}
    const { dir } = await project({ server: BASE_CONFIG.server });
    await migrated(db, dir);
    const app = await Zelkova.create(MigratedModule, testOptions(db, dir));
    const error = await startupError(app.start());
    expect(error.step).toBe(4);
    expect(error.message).toContain('209901010000_app_notes');

    @ZelkovaModule({ migrations: [{ id: 'notes', sql: ['select 1'] }] })
    class BadModule {}
    const bad = await startupError(Zelkova.create(BadModule, testOptions(db, dir)));
    expect(bad.exitCode).toBe(2);
    expect(bad.problems.join('\n')).toContain('The migration ID "notes"');
  });

  it('acceptance 10: a value under a key named password that is not a secret name stops startup with the exit code 2', async () => {
    const { dir } = await project({ ...BASE_CONFIG, app: { crm: { host: 'crm-db.internal', password: 'Hunter2!' } } });
    const error = await startupError(Zelkova.create(AppModule, testOptions(db, dir)));
    expect(error.exitCode).toBe(2);
    expect(error.problems).toEqual([
      'The setting app.crm.password holds a value that is not a secret name. Configuration never holds a secret. ' +
        'Put the secret in the secret store, and give its name here.',
    ]);
    expect(error.message).not.toContain('Hunter2!');
  });

  it('starts an application module that lists nothing to run', async () => {
    @ZelkovaModule({})
    class EmptyModule {}
    const { dir } = await project({ server: BASE_CONFIG.server });
    await migrated(db, dir);
    const app = await Zelkova.create(EmptyModule, testOptions(db, dir));
    apps.push(app);
    await app.start();
    const ready = await app.modules()!.server.fastify.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
  });

  it('serves the console files of console.root, and no console when console.enabled is false', async () => {
    const made = await newProject({
      'zelkova.config.ts': configFile({ server: BASE_CONFIG.server, console: { root: 'web' } }),
    });
    projects.push(made);
    await mkdir(join(made.dir, 'web'));
    await writeFile(join(made.dir, 'web', 'index.html'), '<!doctype html><title>Custom console</title>');
    await migrated(db, made.dir);
    @ZelkovaModule({})
    class EmptyModule {}

    // The test options give `consoleRoot: null`. Without that option, the settings decide.
    const options = testOptions(db, made.dir);
    delete options.consoleRoot;
    const app = await Zelkova.create(EmptyModule, options);
    apps.push(app);
    await app.start();
    const server = app.modules()!.server.fastify;
    for (const url of ['/', '/sign-in', '/invite/abc']) {
      const page = await server.inject({ method: 'GET', url });
      expect(page.statusCode, url).toBe(200);
      expect(page.body).toContain('Custom console');
    }
    expect((await server.inject({ method: 'GET', url: '/v1/nothing' })).statusCode).toBe(404);
    await app.stop();

    const off = await Zelkova.create(EmptyModule, { ...options, env: { ZELKOVA__CONSOLE__ENABLED: 'false' } });
    apps.push(off);
    await off.start();
    expect((await off.modules()!.server.fastify.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
  });

  it('reports the problems of steps 2 and 3 together', async () => {
    @Workflow({ name: 'drafter', description: 'Drafts.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class Drafter {
      constructor(readonly llm: LlmClient) {}
      async run(): Promise<unknown> {
        return null;
      }
    }
    @ZelkovaModule({
      workflows: [Drafter],
      tools: [...tools, ...tools],
      roles: { analyst: ['reports:run', 'crm:raed'] },
      contexts: [CrmContext],
      adapters,
    })
    class BrokenModule {}
    const { dir } = await project(BASE_CONFIG);
    const error = await startupError(Zelkova.create(BrokenModule, testOptions(db, dir)));
    expect(error.step).toBe(2);
    expect(error.problems).toEqual([
      'The tool registry lists the tool "sales_by_month" twice.',
      'The workflow "drafter" (class Drafter) asks for LlmClient, but the application module registers no model. Add a model to the models field.',
      'The role "analyst" grants "crm:raed", but no workflow, tool, operation or model declares it.',
      'No role grants "crm:read", which operation:crm.salesByMonth declares.',
    ]);
  });

  it('takes the version from ZELKOVA_APP_VERSION, else from package.json', async () => {
    const made = await newProject({ 'zelkova.config.ts': configFile(BASE_CONFIG), 'package.json': '{"version":"1.2.3"}' });
    projects.push(made);
    expect((await Zelkova.create(AppModule, testOptions(db, made.dir))).version).toBe('1.2.3');
    expect((await Zelkova.create(AppModule, testOptions(db, made.dir, { ZELKOVA_APP_VERSION: '9.9.9' }))).version).toBe('9.9.9');
  });

  it('cancels the runs of an account when identity suspends it', async () => {
    const { dir } = await project(BASE_CONFIG);
    await migrated(db, dir);
    const app = await Zelkova.create(AppModule, testOptions(db, dir));
    apps.push(app);
    await app.start();
    const modules = app.modules()!;

    const [carol, alice] = [ids('acc'), ids('acc')];
    for (const [id, name, role] of [[carol, 'Carol', 'owner'], [alice, 'Alice', 'member']] as const) {
      await db.pg.query(
        `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', $4)`,
        [id, name, `${name.toLowerCase()}@example.com`, role],
      );
    }
    const cancelled: string[] = [];
    // The runtime tests check the cancel itself. This test checks that the application connects the event to it.
    modules.runtime.cancelRunsOf = async (accountId) => {
      cancelled.push(accountId);
      return 0;
    };
    const owner = { accountId: carol, accountKind: 'person' as const, via: { kind: 'session' as const } };
    await modules.access.scope(() => modules.identity.admin.suspend(owner, alice, 'left the team'));
    expect(cancelled).toEqual([alice]);
  });

  /** Accounts with a password and one old session each: they existed before the factor rule applied. */
  async function oldSessions(): Promise<Record<'olga' | 'pia' | 'quinn' | 'mia', string>> {
    const people = { olga: ['owner', 'none'], pia: ['admin', 'passkey'], quinn: ['admin', 'totp'], mia: ['member', 'none'] } as const;
    const found = {} as Record<keyof typeof people, string>;
    for (const [name, [role, factor]] of Object.entries(people) as [keyof typeof people, (typeof people)[keyof typeof people]][]) {
      const id = ids('acc');
      found[name] = id;
      await db.pg.query(
        `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', $4)`,
        [id, name, `${name}@example.com`, role],
      );
      await db.pg.query(`insert into auth_users (id, name, email, email_verified, two_factor_enabled) values ($1, $2, $3, true, $4)`, [
        id,
        name,
        `${name}@example.com`,
        factor === 'totp',
      ]);
      if (factor === 'passkey') {
        await db.pg.query(
          `insert into auth_passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up) values ($1, 'key', $2, $1, 0, 'singleDevice', false)`,
          [`pk-${name}`, id],
        );
      }
      await db.pg.query(
        `insert into auth_sessions (id, expires_at, token, updated_at, user_id) values ($1, now() + interval '7 days', $1, now(), $2)`,
        [`ses-${name}`, id],
      );
    }
    return found;
  }

  async function sessionHolders(): Promise<string[]> {
    return (await db.pg.query<{ id: string }>('select id from auth_sessions order by id')).rows.map((row) => row.id);
  }

  async function endEntries(): Promise<unknown[]> {
    const found = await db.pg.query<{ account_id: string; meta: unknown }>(
      `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'account.end-sessions'`,
    );
    return found.rows;
  }

  it('the factor rule: a start ends the old session of an owner with no factor, and keeps the others', async () => {
    const { dir } = await project(BASE_CONFIG);
    await migrated(db, dir);
    const people = await oldSessions();
    const app = await Zelkova.create(AppModule, testOptions(db, dir));
    apps.push(app);
    await app.start();

    // An administrator with a passkey or TOTP keeps the session, and so does a member.
    expect(await sessionHolders()).toEqual(['ses-mia', 'ses-pia', 'ses-quinn']);
    expect(await endEntries()).toEqual([
      { account_id: MIGRATE_ACTOR, meta: { action: 'account.end-sessions', target: people.olga, reason: 'factor_required', sessions: 1 } },
    ]);
  });

  it('the factor rule: with identity.requireMfaForAdmins off, a start ends no session', async () => {
    const { dir } = await project({ ...BASE_CONFIG, identity: { requireMfaForAdmins: false } });
    await migrated(db, dir);
    await oldSessions();
    const app = await Zelkova.create(AppModule, testOptions(db, dir));
    apps.push(app);
    await app.start();

    expect(await sessionHolders()).toEqual(['ses-mia', 'ses-olga', 'ses-pia', 'ses-quinn']);
    expect(await endEntries()).toEqual([]);
  });

  it('stops each module in reverse order, and a second stop does nothing', async () => {
    const { dir } = await project(BASE_CONFIG);
    await migrated(db, dir);
    const app = await Zelkova.create(AppModule, testOptions(db, dir));
    await app.start();
    await app.stop();
    await app.stop();
    expect(app.modules()).toBeNull();
  });
});


describe('devMode', () => {
  it('is true only for ZELKOVA_DEV=1 outside NODE_ENV=production', () => {
    expect(devMode({ ZELKOVA_DEV: '1' })).toBe(true);
    expect(devMode({ ZELKOVA_DEV: '1', NODE_ENV: 'development' })).toBe(true);
    expect(devMode({ ZELKOVA_DEV: '1', NODE_ENV: 'production' })).toBe(false);
    expect(devMode({ ZELKOVA_DEV: 'true' })).toBe(false);
    expect(devMode({})).toBe(false);
  });
});
