import { DatabaseAdapter, configureAdapter, markBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, AdapterOperation, BrowserConnectionConfig, BrowserDriver, BrowserSessions, DataAdapter } from '@zelkovajs/adapter-kit/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError, createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { AccountId, AdapterRegistrationId, Caller, NoticeOutboxItem, RequestId, RunId } from '../../src/contracts/index.js';
import { DataContext, DataSource, Operation, Workflow, Zelkova, ZelkovaModule, defineRoles, fromOperation } from '../../src/index.js';
import type { DataAdapterClient, RunningModules, StartedApplication, WorkflowContext } from '../../src/index.js';
import { BASE_CONFIG, configFile, migrated, newDatabase, newProject, testOptions } from '../support/app.js';
import type { Database, Project, TestEngine } from '../support/app.js';

import { sessionWith } from './support.js';

// The re-login notice of SPECS.md, section "Browser connections", part 4, and the notices
// of section "Chat session manager": acceptance tests 43, 45 and 46 of Browser connections
// (#415). Test 44 is in the tests of the adapter kit and of the Slack adapter.

const ids = createIdGenerator(systemClock);
const LOGIN_URL = 'http://localhost:8080/connections/portal/login';
/** The cookie value of a session that the site refuses. No notice may hold it. */
const STALE = 'stale-marker-41c2';

/** The port of the started instance. */
const port: { sessions: BrowserSessions | null } = { sessions: null };

/**
 * A browser adapter whose session check fails for a session with the cookie value `STALE`,
 * or with no session. As a real adapter does, it calls `markExpired` with the version that
 * it read, and then fails with `credential_rejected`.
 */
@DatabaseAdapter({ kind: 'fake-stale-browser' })
class StaleBrowser implements DataAdapter {
  constructor(private readonly config: BrowserConnectionConfig) {}
  /** Startup step 6 gives the port here (#410). */
  bind(sessions: BrowserSessions): BrowserDriver {
    port.sessions = sessions;
    return {
      // An upload runs this check. A state passes, as a valid session does.
      check: async (state) => state,
      openLoginView: async () => {
        throw new Error('The fake has no login view.');
      },
    };
  }
  operations(): Record<string, AdapterOperation> {
    return { visit: { input: z.object({}), effect: 'read' } };
  }
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async execute(_operation: string, _input: unknown, ctx: AdapterCallContext): Promise<unknown> {
    const sessions = port.sessions!;
    const name = this.config.connection;
    const lease = await sessions.lease(name, ctx.signal);
    try {
      const session = await sessions.read(name);
      const version = session.version;
      if (session.state === null || session.state.cookies[0]?.value === STALE) {
        await sessions.markExpired(name, version);
        throw new ZelkovaError('source_unavailable', `The session check of ${name} failed.`, {
          reason: 'credential_rejected',
          connection: name,
          sessionVersion: version,
        });
      }
      return { version };
    } finally {
      await lease.release();
    }
  }
}
markBrowserAdapter(StaleBrowser);

@DataContext('portal')
class PortalContext {
  constructor(@DataSource('portal') private readonly site: DataAdapterClient) {}

  @Operation({ input: z.object({}), permissions: ['portal:use'] })
  visit(input: Record<string, never>) {
    return this.site.execute('visit', input);
  }
}

@Workflow({ name: 'visit-portal', description: 'Visits the portal.', input: z.object({}), version: 1, permissions: ['portal:use'] })
class VisitPortal {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('visit', () => ctx.tools.call('portal_visit', {}));
  }
}

@ZelkovaModule({
  workflows: [VisitPortal],
  tools: [fromOperation('portal.visit', { name: 'portal_visit', description: 'Visits the portal.' })],
  contexts: [PortalContext],
  roles: defineRoles({ 'portal-user': ['portal:use', 'connections:portal'] }),
  adapters: {
    portal: configureAdapter(StaleBrowser, { connection: 'portal', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login' }),
  },
})
class NoticeApp {}

const CONFIG = { ...BASE_CONFIG, browser: { workerUrl: 'ws://browser-worker:3000/' } };
const WORKER_ENV = { ZELKOVA_BROWSER_WORKER_SECRET: 'a'.repeat(64) };

let db: Database;
let project: Project;
let app: StartedApplication | undefined;

beforeEach(async () => {
  db = await newDatabase();
  project = await newProject({ 'zelkova.config.ts': configFile(CONFIG) });
  await migrated(db, project.dir);
});

afterEach(async () => {
  await app?.stop();
  app = undefined;
  port.sessions = null;
  await project.remove();
  await db.close();
});

interface Setup {
  modules: RunningModules;
  engine: TestEngine;
  owner: Caller;
  member: Caller;
  /** The Slack registration of tenant T1, where the owner is linked as U1. */
  linked: { id: AdapterRegistrationId; credential: string };
  /** A Slack registration of tenant T2, where nobody is linked. */
  other: { id: AdapterRegistrationId; credential: string };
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

/** An instance with the connection `portal` and its owner, two Slack registrations, and the owner linked to the first one. */
async function setup(): Promise<Setup> {
  const engine: TestEngine = { memory: null, maxRunning: null };
  app = await Zelkova.create(NoticeApp, testOptions(db, project.dir, WORKER_ENV, engine));
  await app.start();
  const modules = app.modules()!;
  port.sessions = modules.browser.sessions;
  const admin = await person('admin');
  const owner = await person('member');
  const member = await person('member', 'portal-user');
  await modules.access.scope(() => modules.browser.connections.setOwner(admin, 'portal', owner.accountId));
  const register = async (name: string, tenant: string) => {
    const { registration, credential } = await modules.access.scope(() =>
      modules.identity.admin.registerAdapter(admin, { name, provider: 'slack', tenant }),
    );
    return { id: registration.id, credential };
  };
  const linked = await register('slack-one', 'T1');
  const other = await register('slack-two', 'T2');
  const { url } = await modules.identity.links.startFromChannel(linked.id, 'U1');
  const { code } = await modules.identity.links.confirmOnWeb(owner, url.slice(url.lastIndexOf('/') + 1));
  await modules.identity.links.confirmFromChannel(linked.id, 'U1', code);
  return { modules, engine, owner, member, linked, other };
}

/** Starts `visit-portal` as the member, and returns the run after the engine is idle. */
async function visit(s: Setup): Promise<RunId> {
  const { run } = await s.modules.access.scope(() =>
    s.modules.runtime.router.submit({
      requestId: ids('req') as RequestId,
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller: s.member,
      workflow: 'visit-portal',
      input: {},
    }),
  );
  await s.engine.memory!.idle();
  return run.id;
}

/** A GET of the outbox through the API, as the adapter kit sends it. */
async function poll(s: Setup, credential: string, query: string): Promise<{ items: Array<{ id: string; kind: string }>; cursor: string | null }> {
  const response = await s.modules.server.fastify.inject({
    method: 'GET',
    url: `/v1/adapter/outbox?wait=0${query}`,
    headers: { authorization: `Bearer ${credential}` },
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

describe('the re-login notice', () => {
  it('acceptance 43: three runs that wait on one expiry give one notice item, only on the registration of the owner', async () => {
    const s = await setup();
    await s.modules.browser.connections.upload(s.owner, 'portal', sessionWith(STALE));
    const runs = [await visit(s), await visit(s), await visit(s)];
    for (const runId of runs) {
      expect((await s.modules.access.scope(() => s.modules.runtime.runs.get(s.member, runId))).status).toBe('waiting');
    }
    const { rows } = await db.pg.query<{ status: string; expired_at: Date }>(`select status, expired_at from browser_connections where name = 'portal'`);
    expect(rows[0]?.status).toBe('expired');

    const { items } = await s.modules.chat.outbox(s.linked.id, null, 0, { notices: true });
    expect(items).toEqual([
      {
        id: expect.any(String),
        kind: 'notice',
        account: s.owner.accountId,
        platformUser: 'U1',
        text: 'Log in to portal again.',
        url: LOGIN_URL,
      } satisfies NoticeOutboxItem,
    ]);
    expect((await s.modules.chat.outbox(s.other.id, null, 0, { notices: true })).items).toEqual([]);

    // The key holds the time of the expiry, so a second call for the same expiry adds nothing.
    const key = `relogin:portal:${rows[0]!.expired_at.toISOString()}`;
    await s.modules.chat.notify(s.owner.accountId, { text: 'Log in to portal again.', url: LOGIN_URL, key });
    const stored = await db.pg.query<{ adapter_id: string; thread: string | null; run_id: string | null; event: string; item_enc: Uint8Array }>(
      'select adapter_id, thread, run_id, event, item_enc from chat_outbox where run_id is null',
    );
    expect(stored.rows.map((row) => [row.adapter_id, row.thread, row.run_id, row.event])).toEqual([[s.linked.id, null, null, `notice:${key}`]]);
    // The notice holds no session data, and the item is encrypted.
    expect(JSON.stringify(items)).not.toContain(STALE);
    expect(Buffer.from(stored.rows[0]!.item_enc).toString('utf8')).not.toContain('Log in');
  });

  it('gives no notice to an owner with no linked chat account, to a suspended owner, or for a connection that never had a session', async () => {
    const s = await setup();
    // needs-login: the change to expired does not happen, so no notice.
    expect(await visit(s)).toBeDefined();
    expect((await s.modules.chat.outbox(s.linked.id, null, 0, { notices: true })).items).toEqual([]);

    // A suspended account gets no item.
    await db.pg.query(`update accounts set status = 'suspended' where id = $1`, [s.owner.accountId]);
    await s.modules.chat.notify(s.owner.accountId, { text: 'x', url: LOGIN_URL, key: 'k1' });
    // An account with no linked identity gets no item, and notify does not fail.
    await s.modules.chat.notify(s.member.accountId, { text: 'x', url: LOGIN_URL, key: 'k2' });
    expect((await db.pg.query('select seq from chat_outbox')).rows).toEqual([]);
  });

  it('acceptance 45: an adapter that does not ask for the notices gets none, and its cursor moves past them', async () => {
    const s = await setup();
    await s.modules.chat.notify(s.owner.accountId, { text: 'Log in to portal again.', url: LOGIN_URL, key: 'k1' });
    const first = await poll(s, s.linked.credential, '');
    expect(first.items).toEqual([]);
    const { rows } = await db.pg.query<{ seq: string }>('select seq from chat_outbox');
    expect(first.cursor).toBe(String(rows[0]!.seq));
    const again = await poll(s, s.linked.credential, `&after=${first.cursor}`);
    expect(again).toEqual({ items: [], cursor: first.cursor });
    // With kinds=notice, the same adapter gets the item.
    expect((await poll(s, s.linked.credential, '&kinds=notice')).items).toMatchObject([{ kind: 'notice', platformUser: 'U1' }]);
  });

  it('acceptance 45: an outbox read without the notices pages past more than 100 of them to the next run item', async () => {
    const s = await setup();
    for (let i = 0; i < 101; i++) await s.modules.chat.notify(s.owner.accountId, { text: 'x', url: LOGIN_URL, key: `k${i}` });
    // The connection never had a session, so the run waits and adds no notice.
    const runId = await visit(s);
    await db.pg.query(`insert into chat_runs (run_id, thread_key, adapter_id, thread) values ($1, $2, $3, 'C1:1')`, [runId, `${s.linked.id}:C1:1`, s.linked.id]);
    await s.modules.chat.sweep();
    const page = await s.modules.chat.outbox(s.linked.id, null, 0);
    expect(page.items).toMatchObject([{ runId, kind: 'question' }]);
    expect(page.cursor).toBe(page.items[0]!.id);
    expect(Number(page.cursor)).toBe(102);
  });

  it('acceptance 46: a run from a Slack thread with a re-login wait gives a question item with no question field and the login link', async () => {
    const s = await setup();
    await s.modules.browser.connections.upload(s.owner, 'portal', sessionWith(STALE));
    const runId = await visit(s);
    // The run started from a thread of the registration, as a chat start records it.
    await db.pg.query(`insert into chat_runs (run_id, thread_key, adapter_id, thread) values ($1, $2, $3, 'C1:1')`, [
      runId,
      `${s.linked.id}:C1:1`,
      s.linked.id,
    ]);
    await s.modules.chat.sweep();

    const runOnly = await s.modules.chat.outbox(s.linked.id, null, 0);
    expect(runOnly.items).toEqual([{ id: expect.any(String), thread: 'C1:1', runId, kind: 'question', text: `Log in to portal again. ${LOGIN_URL}` }]);
    expect(runOnly.items[0]).not.toHaveProperty('question');
    // With the notices, the notice of the expiry comes first, because the expiry came before the wait.
    expect((await s.modules.chat.outbox(s.linked.id, null, 0, { notices: true })).items.map((item) => item.kind)).toEqual(['notice', 'question']);

    // The owner writes in the thread. Only a login ends the wait, so the reply points to the link, with no model call.
    const ownerInSlack = await s.modules.identity.authenticate.adapter(s.linked.credential, 'U1');
    const reply = await s.modules.access.scope(() =>
      s.modules.chat.handle(ownerInSlack, { adapterId: s.linked.id, thread: 'C1:1' }, { kind: 'text', text: 'done' }),
    );
    expect(reply).toEqual({ kind: 'message', text: expect.stringContaining('log in there') });
  });
});
