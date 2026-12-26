import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defineBrowserConnections } from '../../src/browser/browser.js';
import { createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { AccountId, Caller, RequestId } from '../../src/contracts/index.js';
import { problemsOf } from '../../src/errors.js';
import { StartupError, Zelkova, ZelkovaModule, defineRoles } from '../../src/index.js';
import type { StartedApplication } from '../../src/index.js';
import { configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import { BASE_CONFIG, configFile, migrated, newDatabase, newProject, testOptions } from '../support/app.js';
import type { Database, Project, TestEngine } from '../support/app.js';

import { FakeBrowser, MARKER, OneConnection, TwoConnections, binds, calls, port, sessionWith } from './support.js';

// The tests of browser connections that need a whole instance, with the re-login wait
// (#413).
// A fake browser adapter calls the port, as the adapter of #410 does.

const ids = createIdGenerator(systemClock);

let db: Database;
let project: Project;
// FakeBrowser is a browser adapter, so step 2 needs browser.workerUrl, and step 1 then needs the secret (#411).
const CONFIG = { ...BASE_CONFIG, browser: { workerUrl: 'ws://browser-worker:3000/', maxDownloadBytes: 2048, workerIdleTimeout: '5m', workerConnectTimeout: '45s', workerMaxAge: '50m' } };
const WORKER_ENV = { ZELKOVA_BROWSER_WORKER_SECRET: 'a'.repeat(64) };
const apps: StartedApplication[] = [];

beforeEach(async () => {
  db = await newDatabase();
  project = await newProject({ 'zelkova.config.ts': configFile(CONFIG) });
  await migrated(db, project.dir);
  calls.leased = 0;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  port.sessions = null;
  await project.remove();
  await db.close();
});

/** The problems of step 2 for one connection with this loginUrl and these origins. */
function connectionProblems(loginUrl: string, origins = ['https://p.test']): readonly string[] {
  try {
    defineBrowserConnections({ portal: configureAdapter(FakeBrowser, { connection: 'portal', origins, loginUrl }) });
    return [];
  } catch (error) {
    return problemsOf(error);
  }
}

async function started(appModule: object, engine?: TestEngine): Promise<StartedApplication> {
  const app = await Zelkova.create(appModule, testOptions(db, project.dir, WORKER_ENV, engine));
  apps.push(app);
  await app.start();
  port.sessions = app.modules()!.browser.sessions;
  return app;
}

async function person(systemRole: 'admin' | 'member', role?: string): Promise<Caller> {
  const id = ids('acc');
  await db.pg.query(
    `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', $4)`,
    [id, id, `${id}@example.com`, systemRole],
  );
  if (role !== undefined) await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, $2, $1)`, [id, role]);
  return { accountId: id as AccountId, accountKind: 'person', via: { kind: 'session' } };
}

async function runVisit(app: StartedApplication, engine: TestEngine, caller: Caller, workflow = 'visit-portal') {
  const modules = app.modules()!;
  const { run } = await modules.access.scope(() =>
    modules.runtime.router.submit({
      requestId: ids('req') as RequestId,
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller,
      workflow,
      input: {},
    }),
  );
  await engine.memory!.idle();
  return modules.access.scope(() => modules.runtime.runs.get(caller, run.id));
}

describe('the browser module in an instance', () => {
  it('the start adds a needs-login row for each connection, and declares connections:<name>', async () => {
    await started(TwoConnections);
    const { rows } = await db.pg.query<{ name: string; status: string; in_use: boolean; origins: string[] }>(
      'select name, status, in_use, origins from browser_connections order by name',
    );
    expect(rows).toEqual([
      { name: 'crm-web', status: 'needs-login', in_use: true, origins: ['https://crm.example.test'] },
      { name: 'portal', status: 'needs-login', in_use: true, origins: ['https://portal.example.test'] },
    ]);

    // The permission is declared: a role that grants it passes the startup checks, and a
    // module whose roles do not grant it stops at step 3.
    @ZelkovaModule({ adapters: { portal: configureAdapter(FakeBrowser, { connection: 'portal', origins: ['https://p.test'], loginUrl: 'https://p.test/' }) } })
    class NoRole {}
    const failure = await Zelkova.create(NoRole, testOptions(db, project.dir, WORKER_ENV)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StartupError);
    expect((failure as StartupError).problems.join('\n')).toContain('No role grants "connections:portal"');
  });

  it('binds each browser adapter at step 6, before its open, with its settings, and gives its driver to the browser module (#410, #806, #807)', async () => {
    binds.length = 0;
    const app = await started(TwoConnections);
    const modules = app.modules()!;
    expect(binds.map(({ connection, worker, settings, opened }) => ({ connection, worker, settings, opened })).sort((a, b) => a.connection.localeCompare(b.connection))).toEqual([
      { connection: 'crm-web', worker: { url: CONFIG.browser.workerUrl, secret: WORKER_ENV.ZELKOVA_BROWSER_WORKER_SECRET }, settings: { maxDownloadBytes: 2048, workerIdleTimeoutMs: 300_000, workerConnectTimeoutMs: 45_000, workerMaxAgeMs: 3_000_000 }, opened: false },
      { connection: 'portal', worker: { url: CONFIG.browser.workerUrl, secret: WORKER_ENV.ZELKOVA_BROWSER_WORKER_SECRET }, settings: { maxDownloadBytes: 2048, workerIdleTimeoutMs: 300_000, workerConnectTimeoutMs: 45_000, workerMaxAgeMs: 3_000_000 }, opened: false },
    ]);
    // Each adapter gets a port for its own connection only (#824).
    const signal = new AbortController().signal;
    const own = binds.find((bind) => bind.connection === 'portal')!.sessions;
    const before = await modules.browser.sessions.read('crm-web');
    const refused = { code: 'internal', message: 'A browser adapter can use only its own connection.' };
    await expect(own.lease('crm-web', signal)).rejects.toMatchObject(refused);
    await expect(own.read('crm-web')).rejects.toMatchObject(refused);
    await expect(own.write('crm-web', sessionWith('other', 'crm.example.test'), before.version)).rejects.toMatchObject(refused);
    await expect(own.markExpired('crm-web', before.version)).rejects.toMatchObject(refused);
    await expect(own.markActive('crm-web', before.version)).rejects.toMatchObject(refused);
    expect(await modules.browser.sessions.read('crm-web')).toEqual(before);
    expect(await own.read('portal')).toEqual(await modules.browser.sessions.read('portal'));
    expect(modules.browser.drivers.get('portal')).toBe(binds.find((bind) => bind.connection === 'portal')!.driver);
    // The adapter of `crm-web` has the name `crm`: the key is the connection name.
    expect(modules.browser.drivers.get('crm-web')).toBe(binds.find((bind) => bind.connection === 'crm-web')!.driver);
    expect(modules.browser.drivers.has('crm')).toBe(false);
  });

  it.each([
    ['ws://browser-worker:3000/', true],
    ['ws://10.0.0.5:3000/', true],
    ['ws://127.0.0.1:3000/', false],
    ['ws://127.1.2.3:3000/', false],
    ['ws://localhost:3000/', false],
    ['ws://worker.localhost:3000/', false],
    ['ws://[::1]:3000/', false],
    ['wss://browser-worker.example.com/', false],
  ])('writes one warning at the start for a ws: URL of a host that is not a loopback host: %s (#821)', async (workerUrl, warns) => {
    const other = await newProject({ 'zelkova.config.ts': configFile({ ...BASE_CONFIG, browser: { workerUrl } }) });
    try {
      const lines: Array<{ level: string; module: string; msg: string }> = [];
      const options = { ...testOptions(db, other.dir, WORKER_ENV), out: (line: string) => lines.push(JSON.parse(line)) };
      await Zelkova.create(OneConnection, options);
      const warnings = lines.filter((line) => line.level === 'warn' && line.module === 'browser');
      expect(warnings).toHaveLength(warns ? 1 : 0);
      if (warns) expect(warnings[0]!.msg).toMatch(/browser\.workerUrl.*worker secret and each session.*clear text/);
      // The secret is not in the output.
      expect(lines.map((line) => JSON.stringify(line)).join('')).not.toContain(WORKER_ENV.ZELKOVA_BROWSER_WORKER_SECRET);
    } finally {
      await other.remove();
    }
  });

  it('writes one warning at the start for each http: origin of a host that is not a loopback host (#823)', async () => {
    const connection = (name: string, origins: string[]) => configureAdapter(FakeBrowser, { connection: name, origins, loginUrl: `${origins[0]}/login` });
    @ZelkovaModule({
      roles: defineRoles({ user: ['connections:intranet', 'connections:wiki', 'connections:local', 'connections:portal'] }),
      adapters: {
        intranet: connection('intranet', ['http://intranet.example', 'https://sso.example']),
        wiki: connection('wiki', ['http://wiki.internal:8080']),
        local: connection('local', ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']),
        portal: connection('portal', ['https://portal.example']),
      },
    })
    class HttpOrigins {}
    const lines: Array<{ level: string; module: string; msg: string }> = [];
    await Zelkova.create(HttpOrigins, { ...testOptions(db, project.dir, WORKER_ENV), out: (line: string) => lines.push(JSON.parse(line)) });
    const warnings = lines.filter((line) => line.level === 'warn' && line.module === 'browser' && line.msg.includes('origin')).map((line) => line.msg);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/browser connection "intranet".*origin "http:\/\/intranet\.example".*session cookies.*clear text/);
    expect(warnings[1]).toMatch(/browser connection "wiki".*origin "http:\/\/wiki\.internal:8080"/);
  });

  it('refuses a bad connection at step 2 and lists each problem', async () => {
    const bad = (connection: string, origins: string[], loginUrl: string) => configureAdapter(FakeBrowser, { connection, origins, loginUrl });
    @ZelkovaModule({
      adapters: {
        a: bad('under_score', ['https://a.test'], 'https://a.test/'),
        b: bad('two', ['https://b.test/path'], 'https://b.test/'),
        c: bad('two', ['https://c.test'], 'https://c.test/'),
        d: bad('elsewhere', ['https://d.test'], 'https://e.test/login'),
      },
    })
    class Bad {}
    const failure = await Zelkova.create(Bad, testOptions(db, project.dir, WORKER_ENV)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StartupError);
    const problems = (failure as StartupError).problems.join('\n');
    expect(problems).toContain('The browser adapter "a" has a connection name that does not match ^[a-z][a-z0-9-]{0,62}$');
    expect(problems).toContain('The item origins[0] of the browser connection "two" is not an http or https origin');
    expect(problems).toContain('name the same browser connection "two"');
    expect(problems).toContain('The loginUrl of the browser connection "elsewhere" is not on an allowed origin');
  });

  it.each(['someone', ':hunter2', 'someone:hunter2'])('refuses the loginUrl part "%s@", and the problem does not show it (#950)', (userinfo) => {
    // The exact text shows that the problem holds no part of the URL.
    expect(connectionProblems(`https://${userinfo}@p.test/login`)).toEqual([
      'The loginUrl of the browser connection "portal" holds a user or a password. Remove them from the URL.',
    ]);
  });

  it('accepts a loginUrl with a query', () => {
    expect(connectionProblems('https://p.test/login?next=a@b:c')).toEqual([]);
  });

  // The URL parser accepts the first item and refuses the second one.
  it.each(['https://someone:hunter2@q.test', 'https://someone:hunter2@q test'])('refuses the origin "%s", and the problem gives only its position (#952)', (origin) => {
    expect(connectionProblems('https://p.test/login', ['https://p.test', origin])).toEqual([
      'The item origins[1] of the browser connection "portal" is not an http or https origin. Give only the scheme, the host and the port.',
    ]);
  });

  it('refuses a browser.leaseTtl under 15s at step 2', async () => {
    const short = await newProject({ 'zelkova.config.ts': configFile({ ...CONFIG, browser: { ...CONFIG.browser, leaseTtl: '10s' } }) });
    try {
      const failure = await Zelkova.create(TwoConnections, testOptions(db, short.dir, WORKER_ENV)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StartupError);
      expect((failure as StartupError).step).toBe(2);
      expect((failure as StartupError).problems.join('\n')).toContain('browser.leaseTtl must be 15s or more');
    } finally {
      await short.remove();
    }
  });

  it('a member without connections:portal gets permission_denied that names it, with no lease', async () => {
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await started(TwoConnections, engine);
    const member = await person('member', 'visitor');

    const view = await runVisit(app, engine, member);
    expect(view.status).toBe('failed');
    expect(view.error?.code).toBe('permission_denied');
    expect(calls.leased).toBe(0);
    expect((await db.pg.query('select id from browser_leases')).rows).toEqual([]);
    await app.modules()!.logger.flush();
    const { rows } = await db.pg.query<{ meta: Record<string, string> }>(`select meta from logs where kind = 'access.denied'`);
    expect(rows.map((row) => row.meta['missing'])).toContain('connections:portal');
  });

  it('a run that uses the session holds no marker in its result, its error or its log entries', async () => {
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await started(TwoConnections, engine);
    const modules = app.modules()!;
    const admin = await person('admin');
    await modules.browser.connections.upload(admin, 'portal', sessionWith(MARKER));
    const member = await person('member', 'portal-user');

    const view = await runVisit(app, engine, member);
    expect(view.status).toBe('succeeded');
    expect(view.result).toEqual({ hasSession: true, version: 1 });
    expect(calls.leased).toBe(1);
    // The adapter released its lease.
    expect((await db.pg.query('select id from browser_leases')).rows).toEqual([]);
    await modules.logger.flush();
    const logs = await db.pg.query('select * from logs');
    expect(JSON.stringify(logs.rows)).not.toContain(MARKER);
    expect(JSON.stringify(view)).not.toContain(MARKER);
  });

  it('a connection that the code no longer declares keeps its row with inUse false', async () => {
    const first = await started(TwoConnections);
    const admin = await person('admin');
    await first.modules()!.browser.connections.upload(admin, 'crm-web', sessionWith('keep', 'crm.example.test'));
    await first.stop();
    apps.splice(0);

    const second = await started(OneConnection);
    const list = await second.modules()!.access.scope(() => second.modules()!.browser.connections.list(admin));
    expect(list.map((c) => [c.name, c.inUse])).toEqual([
      ['crm-web', false],
      ['portal', true],
    ]);
    // The session stays until a person logs the connection out.
    expect(list[0]?.status).toBe('active');
    expect(list[0]?.session).not.toBeNull();
  });

  it('a start removes a user and a password from the stored loginUrl of an unused connection (#953)', async () => {
    const stored = [
      ['both', 'https://someone:hunter2@p.test/login?next=a@b:c', 'https://p.test/login?next=a@b:c'],
      ['user', 'https://someone@p.test', 'https://p.test'],
      ['password', 'https://:hunter2@p.test:8443/#a@b', 'https://p.test:8443/#a@b'],
      ['at-sign', 'https://someone:hun@ter2@p.test/', 'https://p.test/'],
      ['backslash', 'https:\\\\someone:hunter2@p.test/', 'https:\\\\p.test/'],
      ['no-slash', 'https:someone:hunter2@p.test/', 'https:p.test/'],
      ['clean', 'https://p.test/@me?next=a@b:c', 'https://p.test/@me?next=a@b:c'],
    ];
    for (const [name, loginUrl] of stored) {
      await db.pg.query(
        `insert into browser_connections (name, adapter, origins, login_url, status, in_use) values ($1, 'old', '{https://p.test}', $2, 'needs-login', false)`,
        [name, loginUrl],
      );
    }
    await started(OneConnection);
    const { rows } = await db.pg.query<{ name: string; login_url: string }>('select name, login_url from browser_connections where not in_use');
    expect(Object.fromEntries(rows.map((row) => [row.name, row.login_url]))).toEqual(Object.fromEntries(stored.map(([name, , clean]) => [name, clean])));
  });

  it('a run waits for the owner, and the login of the owner ends the wait', async () => {
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await started(TwoConnections, engine);
    const modules = app.modules()!;
    const admin = await person('admin');
    const owner = await person('member');
    const member = await person('member', 'portal-user');
    await modules.access.scope(() => modules.browser.connections.setOwner(admin, 'portal', owner.accountId));

    const waiting = await runVisit(app, engine, member);
    expect(waiting.status).toBe('waiting');
    expect((await db.pg.query(`select status from browser_connections where name = 'portal'`)).rows).toEqual([{ status: 'needs-login' }]);
    const mine = (caller: Caller) => modules.access.scope(() => modules.runtime.runs.list(caller, { waiting: 'mine' }));
    const listed = await mine(owner);
    expect(listed.items.map((run) => run.id)).toEqual([waiting.id]);
    expect(listed.items[0]?.wait).toMatchObject({
      name: 'relogin:portal:1',
      question: 'Log in to portal again. http://localhost:8080/connections/portal/login',
      relogin: { connection: 'portal', loginViewUrl: 'http://localhost:8080/connections/portal/login' },
    });
    expect((await mine(member)).items).toEqual([]);

    await modules.browser.connections.upload(owner, 'portal', sessionWith('fresh'));
    await engine.memory!.idle();
    const done = await modules.access.scope(() => modules.runtime.runs.get(member, waiting.id));
    expect(done.status).toBe('succeeded');
    expect(done.result).toEqual({ hasSession: true, version: 1 });
    expect(calls.leased).toBe(2);
  });

  it('an operation with onSourceFailure: partial waits for a login, and gives no partial result', async () => {
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await started(TwoConnections, engine);
    const modules = app.modules()!;
    const admin = await person('admin');
    const member = await person('member', 'portal-user');

    const waiting = await runVisit(app, engine, member, 'visit-portal-partial');
    expect(waiting.status).toBe('waiting');
    await modules.browser.connections.upload(admin, 'portal', sessionWith('fresh'));
    await engine.memory!.idle();
    const done = await modules.access.scope(() => modules.runtime.runs.get(member, waiting.id));
    expect(done.result).toEqual({ value: { hasSession: true, version: 1 }, incomplete: false, unavailable: [] });
  });

  it('a connection with no owner gives the wait to the administrators, and a login of an administrator ends it', async () => {
    const engine: TestEngine = { memory: null, maxRunning: null };
    const app = await started(TwoConnections, engine);
    const modules = app.modules()!;
    const admin = await person('admin');
    const member = await person('member', 'portal-user');

    const waiting = await runVisit(app, engine, member);
    expect(waiting.status).toBe('waiting');
    const { rows } = await db.pg.query<{ answerable_by: object }>('select answerable_by from run_waits where run_id = $1', [waiting.id]);
    expect(rows).toEqual([{ answerable_by: { permission: 'zelkova:adapters', humanOnly: true } }]);
    await modules.logger.flush();
    const logged = await db.pg.query<{ meta: Record<string, unknown> }>(`select meta from logs where kind = 'wait' and run_id = $1`, [waiting.id]);
    expect(logged.rows.map((row) => row.meta)).toEqual([{ event: 'opened', noOwner: true }]);
    const listed = await modules.access.scope(() => modules.runtime.runs.list(admin, { waiting: 'mine' }));
    expect(listed.items.map((run) => run.id)).toEqual([waiting.id]);

    await modules.browser.connections.upload(admin, 'portal', sessionWith('fresh'));
    await engine.memory!.idle();
    expect((await modules.access.scope(() => modules.runtime.runs.get(member, waiting.id))).status).toBe('succeeded');
  });
});
