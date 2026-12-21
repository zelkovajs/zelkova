import { sealSessionFile } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserDriver, SessionFile } from '@zelkovajs/adapter-kit/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError, createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { AccountId, Caller } from '../../src/contracts/index.js';
import { browserContribution, browserMigrations, createBrowser, resolveBrowserSettings } from '../../src/browser/index.js';
import type { BrowserSettingsInput, RunningBrowser } from '../../src/browser/index.js';
import type { ReloginRuleSource } from '../../src/runtime/index.js';
import type { RunningServer } from '../../src/server/index.js';
import { runRetention } from '../../src/store/index.js';
import type { SqlMigration } from '../../src/store/index.js';
import { PUBLIC_URL, newServerHarness } from '../server/support/harness.js';
import type { ServerHarness } from '../server/support/harness.js';

import { MARKER, sessionWith, shiftClock } from './support.js';
import type { ShiftClock } from './support.js';

// The tests of browser connections of #409 that need no run: the routes, the session at rest, the version check and the leases.
//
// The tests of `the context leases` need several instances at once to show the limit
// across instances.
// They run on one instance with two leases, because the advisory lock and the lease rows
// are the same for one instance and for many.

const ids = createIdGenerator(systemClock);

let h: ServerHarness;
let clock: ShiftClock;
let browser: RunningBrowser;
let server: RunningServer;
let carol: AccountId;
let service: AccountId;
/** The session check of the fake driver of each connection. By default, each state passes. */
let check: BrowserDriver['check'];

const DECLARATIONS = [
  { name: 'portal', adapter: 'portal', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login', maxContexts: 1 },
  { name: 'crm-web', adapter: 'crm-web', origins: ['https://crm.example.test'], loginUrl: 'https://crm.example.test/', maxContexts: 1 },
];

beforeAll(async () => {
  h = await newServerHarness();
  for (const migration of browserMigrations as SqlMigration[]) for (const statement of migration.sql) await h.pg.query(statement);
  carol = ids('acc');
  service = ids('acc');
  await h.pg.query(
    `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Carol', 'carol@example.com', 'active', 'member')`,
    [carol],
  );
  await h.pg.query(
    `insert into accounts (id, kind, display_name, service_name, status, system_role) values ($1, 'service', 'CI', 'ci', 'active', 'member')`,
    [service],
  );
});

afterAll(async () => {
  await browser?.close();
  await h?.close();
});

/** Starts a new browser module with the settings, on the same tables. */
async function startBrowser(settings: BrowserSettingsInput = {}): Promise<void> {
  await browser?.close();
  clock = shiftClock();
  browser = createBrowser({
    store: h.store,
    logger: h.logger,
    access: h.access,
    declarations: DECLARATIONS,
    settings,
    instanceId: 'test-instance',
    clock,
    out: () => {},
  });
  await browser.start();
  // Startup step 6 sets each driver from `bind`. The fake gives each upload to `check`.
  for (const { name } of DECLARATIONS) {
    browser.drivers.set(name, {
      check: (state) => check(state),
      openLoginView: () => Promise.reject(new Error('The fake has no login view.')),
    });
  }
  server = h.serverWith({ browser: browser.connections });
}

beforeEach(async () => {
  await browser?.close();
  await h.pg.query('delete from browser_upload_codes');
  await h.pg.query('delete from browser_leases');
  await h.pg.query('delete from browser_connections');
  check = async (state) => state;
  await startBrowser();
});

const session = (accountId: AccountId): Caller => ({ accountId, accountKind: 'person', via: { kind: 'session' } });

async function call(method: 'GET' | 'PATCH' | 'PUT' | 'DELETE' | 'POST', url: string, options: { cookie?: string; code?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { origin: PUBLIC_URL };
  if (options.cookie !== undefined) headers['cookie'] = options.cookie;
  if (options.code !== undefined) headers['zelkova-upload-code'] = options.code;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return server.fastify.inject({ method, url, headers, ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}) });
}

async function setOwner(owner: AccountId | null): Promise<void> {
  const response = await call('PATCH', '/v1/browser-connections/portal', { cookie: h.alice.cookie, body: { owner } });
  expect(response.statusCode, response.body).toBe(200);
}

describe('the routes of /v1/browser-connections', () => {
  it('list each connection for zelkova:adapters, and only the owned ones for a member', async () => {
    await setOwner(h.bob.id);
    const all = await call('GET', '/v1/browser-connections', { cookie: h.alice.cookie });
    expect(all.json().items.map((c: { name: string }) => c.name)).toEqual(['crm-web', 'portal']);
    const mine = await call('GET', '/v1/browser-connections', { cookie: h.bob.cookie });
    expect(mine.json().items.map((c: { name: string }) => c.name)).toEqual(['portal']);
    const one = await call('GET', '/v1/browser-connections/portal', { cookie: h.bob.cookie });
    expect(one.json()).toMatchObject({ origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login', owner: h.bob.id });
    expect((await call('GET', '/v1/browser-connections/crm-web', { cookie: h.bob.cookie })).statusCode).toBe(403);
    expect((await call('GET', '/v1/browser-connections/nothing', { cookie: h.alice.cookie })).statusCode).toBe(404);
  });

  it('a member who is not the owner gets 403 on PUT .../session', async () => {
    const response = await call('PUT', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie, body: sessionWith('x') });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'permission_denied' } });
    // The owner saves a session, and the status becomes active.
    await setOwner(h.bob.id);
    const saved = await call('PUT', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie, body: sessionWith('x') });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ status: 'active', session: { updatedBy: h.bob.id } });
  });

  it('an upload code works once, for one connection, for 10 minutes, and the table holds only its hash', async () => {
    await setOwner(h.bob.id);
    const create = async (name: string): Promise<string> => {
      const response = await call('POST', `/v1/browser-connections/${name}/upload-codes`, { cookie: h.alice.cookie });
      expect(response.statusCode, response.body).toBe(201);
      return (response.json() as { code: string }).code;
    };
    const code = await create('portal');
    expect(code).toMatch(/^zbu_[A-Za-z0-9_-]{43}$/);
    // GET of its own connection does not use it up.
    expect((await call('GET', '/v1/browser-connections/portal', { code })).statusCode).toBe(200);
    const first = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('one') });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ status: 'active', session: { updatedBy: h.alice.id } });
    expect((await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('two') })).statusCode).toBe(401);

    const other = await create('portal');
    expect((await call('PUT', '/v1/browser-connections/crm-web/session', { code: other, body: sessionWith('two') })).statusCode).toBe(401);

    const old = await create('portal');
    clock.shift(10 * 60_000 + 1);
    expect((await call('PUT', '/v1/browser-connections/portal/session', { code: old, body: sessionWith('two') })).statusCode).toBe(401);

    // A bad code gets 401 before the server reads the body, so a bad body changes nothing.
    const early = await call('PUT', '/v1/browser-connections/portal/session', { code: `zbu_${'A'.repeat(43)}`, body: { cookies: 'x', origins: [] } });
    expect(early.statusCode, early.body).toBe(401);

    // A code with another credential is refused.
    const mixed = await server.fastify.inject({
      method: 'GET',
      url: '/v1/browser-connections/portal',
      headers: { 'zelkova-upload-code': await create('portal'), authorization: 'Bearer abc' },
    });
    expect(mixed.statusCode).toBe(401);

    const { rows } = await h.pg.query<Record<string, unknown>>('select * from browser_upload_codes');
    expect(rows.length).toBe(4);
    expect(JSON.stringify(rows)).not.toContain(code.slice(4));
    expect(rows.every((row) => (row['code_hash'] as Uint8Array).length === 32)).toBe(true);
  });

  it('deletes the session at a change of the owner to a different value, and only then (#817)', async () => {
    const view = () => browser.connections.get(session(h.alice.id), 'portal');
    // A connection with no session stays as it is.
    const empty = await browser.sessions.read('portal');
    await setOwner(h.bob.id);
    expect(await browser.sessions.read('portal')).toEqual(empty);
    await browser.saveSession('portal', sessionWith('login-of-bob'), h.bob.id);
    const { version } = await browser.sessions.read('portal');

    // The same owner, and a PATCH with only the check setting, keep the session.
    await setOwner(h.bob.id);
    await browser.connections.setCheck(session(h.alice.id), 'portal', { cron: '0 7 * * *' });
    expect(await browser.sessions.read('portal')).toMatchObject({ version });
    expect(await view()).toMatchObject({ status: 'active', owner: h.bob.id });

    await setOwner(h.alice.id);
    expect(await browser.sessions.read('portal')).toEqual({ state: null, version: version + 1 });
    expect(await view()).toMatchObject({ status: 'needs-login', owner: h.alice.id, session: null });

    await browser.saveSession('portal', sessionWith('login-of-alice'), h.alice.id);
    await setOwner(null);
    expect((await browser.sessions.read('portal')).state).toBeNull();
    expect(await view()).toMatchObject({ status: 'needs-login', owner: null });

    const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
    const entries = logs.items.filter((item) => item.meta?.['action'] === 'browser.set-owner').map((item) => item.meta?.['sessionDeleted']);
    expect(entries.filter((deleted) => deleted === true)).toHaveLength(2);
    expect(entries).toContain(false);
  });

  it('a code of a creator that lost the right gets 401', async () => {
    await setOwner(h.bob.id);
    const response = await call('POST', '/v1/browser-connections/portal/upload-codes', { cookie: h.bob.cookie });
    const { code } = response.json() as { code: string };
    await setOwner(null);
    expect((await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('x') })).statusCode).toBe(401);
  });

  it('an upload with a code runs the session check under a check lease, and the admin entry names the creator of the code', async () => {
    await setOwner(h.bob.id);
    const { code } = (await call('POST', '/v1/browser-connections/portal/upload-codes', { cookie: h.bob.cookie })).json() as { code: string };
    const leases: unknown[] = [];
    check = async (state) => {
      leases.push(...(await h.pg.query('select purpose, account_id from browser_leases')).rows);
      return state;
    };
    const saved = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('good') });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ status: 'active', session: { updatedBy: h.bob.id } });
    expect(leases).toEqual([{ purpose: 'check', account_id: h.bob.id }]);
    expect((await h.pg.query('select id from browser_leases')).rows).toEqual([]);
    await h.logger.flush();
    const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
    const entry = logs.items.find((item) => item.meta?.['action'] === 'browser.session-saved');
    expect(entry).toMatchObject({ kind: 'admin', accountId: h.bob.id, meta: { target: 'portal', via: 'cli' } });
  });

  it('a session that fails the check is invalid_input, the stored session and the status stay, and the code is used', async () => {
    await setOwner(h.bob.id);
    await browser.connections.upload(session(h.bob.id), 'portal', sessionWith('stored'));
    const before = await browser.sessions.read('portal');
    const { code } = (await call('POST', '/v1/browser-connections/portal/upload-codes', { cookie: h.bob.cookie })).json() as { code: string };
    check = async () => null;
    const refused = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('bad') });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json()).toMatchObject({ error: { code: 'invalid_input', details: { reason: 'session_check_failed' } } });
    expect(await browser.sessions.read('portal')).toEqual(before);
    expect((await call('GET', '/v1/browser-connections/portal', { cookie: h.bob.cookie })).json()).toMatchObject({ status: 'active' });
    // A session caller gets the same check.
    const direct = await call('PUT', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie, body: sessionWith('bad') });
    expect(direct.statusCode).toBe(400);
    check = async (state) => state;
    expect((await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('good') })).statusCode).toBe(401);
    expect(await browser.sessions.read('portal')).toEqual(before);
  });

  it('an upload with no worker or no free context is 503, and the code stays valid', async () => {
    await setOwner(h.bob.id);
    const { code } = (await call('POST', '/v1/browser-connections/portal/upload-codes', { cookie: h.bob.cookie })).json() as { code: string };
    check = () => Promise.reject(new ZelkovaError('source_unavailable', 'The worker is down.', { reason: 'connection_failed' }));
    const down = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('x') });
    expect(down.statusCode, down.body).toBe(503);
    expect(down.json()).toMatchObject({ error: { code: 'source_unavailable', details: { reason: 'connection_failed' } } });

    // The queue timeout is shorter than the lease TTL, so the jump of the clock does not end the held lease.
    await startBrowser({ queueTimeout: '30s', leaseTtl: '60s' });
    check = async (state) => state;
    const held = await browser.acquire('portal', 'operation', new AbortController().signal);
    const busy = call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('x') });
    await new Promise((resolve) => setTimeout(resolve, 300));
    clock.shift(30_001);
    const limited = await busy;
    expect(limited.statusCode, limited.body).toBe(503);
    expect(limited.json()).toMatchObject({ error: { code: 'source_unavailable', details: { reason: 'context_limit' } } });
    await held.release();

    const saved = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('x') });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ status: 'active' });
  });

  it('an upload while a login view holds the last context is 503 at once, and the code stays valid (#632)', async () => {
    await setOwner(h.bob.id);
    const { code } = (await call('POST', '/v1/browser-connections/portal/upload-codes', { cookie: h.bob.cookie })).json() as { code: string };
    let checks = 0;
    check = async (state) => {
      checks += 1;
      return state;
    };
    const view = await browser.acquire('portal', 'login-view', new AbortController().signal, { accountId: h.alice.id });
    // The clock does not move, so a wait of any length would not end. The reply comes at once.
    const refused = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('x') });
    expect(refused.statusCode, refused.body).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'source_unavailable', details: { reason: 'context_limit', connection: 'portal' } } });
    expect(checks).toBe(0);
    expect((await h.pg.query('select purpose from browser_leases')).rows).toEqual([{ purpose: 'login-view' }]);
    await view.release();

    const saved = await call('PUT', '/v1/browser-connections/portal/session', { code, body: sessionWith('x') });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ status: 'active' });
    expect(checks).toBe(1);
  });

  it('PATCH with origins is invalid_input, and the origins do not change', async () => {
    const response = await call('PATCH', '/v1/browser-connections/portal', { cookie: h.alice.cookie, body: { origins: ['https://evil.test'] } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
    const { rows } = await h.pg.query('select origins from browser_connections where name = $1', ['portal']);
    expect(rows).toEqual([{ origins: ['https://portal.example.test'] }]);
  });

  it('a service account as the owner is invalid_input, and the owner does not change', async () => {
    const response = await call('PATCH', '/v1/browser-connections/portal', { cookie: h.alice.cookie, body: { owner: service } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'owner' } } });
    expect((await h.pg.query('select owner_id from browser_connections where name = $1', ['portal'])).rows).toEqual([{ owner_id: null }]);
  });

  it('PATCH needs zelkova:adapters, and a check setting needs an owner and a valid cron expression', async () => {
    expect((await call('PATCH', '/v1/browser-connections/portal', { cookie: h.bob.cookie, body: { owner: h.bob.id } })).statusCode).toBe(403);
    const noOwner = await call('PATCH', '/v1/browser-connections/portal', { cookie: h.alice.cookie, body: { check: { cron: '0 7 * * *' } } });
    expect(noOwner.json()).toMatchObject({ error: { code: 'invalid_input', details: { reason: 'no_owner' } } });
    const bad = await call('PATCH', '/v1/browser-connections/portal', {
      cookie: h.alice.cookie,
      body: { owner: carol, check: { cron: '0 7 * * *', timezone: 'Mars/Base' } },
    });
    expect(bad.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'check.timezone' } } });
    // The PATCH changed neither field.
    expect((await h.pg.query('select owner_id from browser_connections where name = $1', ['portal'])).rows).toEqual([{ owner_id: null }]);
    const good = await call('PATCH', '/v1/browser-connections/portal', {
      cookie: h.alice.cookie,
      body: { owner: carol, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } },
    });
    expect(good.json()).toMatchObject({ owner: carol, check: { cron: '0 7 * * *', timezone: 'Asia/Seoul' } });
  });

  it('log out deletes the session, adds 1 to the version and sets needs-login', async () => {
    await setOwner(h.bob.id);
    await call('PUT', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie, body: sessionWith('x') });
    const response = await call('DELETE', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie });
    expect(response.statusCode).toBe(204);
    const { rows } = await h.pg.query<Record<string, unknown>>('select status, session_enc, session_version from browser_connections where name = $1', [
      'portal',
    ]);
    expect(rows.map((row) => ({ ...row, session_version: Number(row['session_version']) }))).toEqual([
      { status: 'needs-login', session_enc: null, session_version: 2 },
    ]);
    expect(await browser.sessions.read('portal')).toEqual({ state: null, version: 2 });
  });
});

describe('the session file (#887)', () => {
  /** A new key for the connection, from the console session of the person. */
  const newKey = async (cookie: string, name = 'portal'): Promise<string> => {
    const response = await call('POST', `/v1/browser-connections/${name}/session-file-keys`, { cookie });
    expect(response.statusCode, response.body).toBe(201);
    return (response.json() as { publicKey: string }).publicKey;
  };
  const upload = (cookie: string, file: unknown, name = 'portal') => call('PUT', `/v1/browser-connections/${name}/session-file`, { cookie, body: file });
  const keys = async () => (await h.pg.query<Record<string, unknown>>('select * from browser_upload_keys')).rows;
  const refusedFile = (response: { statusCode: number; json: () => unknown; body: string }) => {
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_input', details: { reason: 'session_file' } } });
  };

  it('a file works once, the instance deletes the key after the upload, and the admin entry names the method', async () => {
    await setOwner(h.bob.id);
    const file = sealSessionFile(sessionWith(MARKER), await newKey(h.bob.cookie), 'portal');
    // The file holds no cookie value as plain text.
    expect(JSON.stringify(file)).not.toContain(MARKER);
    // The table keeps the private key encrypted.
    const [stored] = await keys();
    expect(Buffer.from(stored!['private_key_enc'] as Uint8Array).toString('latin1')).not.toContain('MC4CAQAwBQYDK2Vu');

    const saved = await upload(h.bob.cookie, file);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ status: 'active', session: { updatedBy: h.bob.id } });
    expect(JSON.stringify((await browser.sessions.read('portal')).state)).toContain(MARKER);
    expect(await keys()).toEqual([]);

    refusedFile(await upload(h.bob.cookie, file));
    await h.logger.flush();
    const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
    const entry = logs.items.find((item) => item.meta?.['action'] === 'browser.session-saved');
    expect(entry).toMatchObject({ kind: 'admin', accountId: h.bob.id, meta: { target: 'portal', via: 'session-file' } });
    expect(JSON.stringify(logs.items)).not.toContain(MARKER);
    expect(JSON.stringify(h.lines)).not.toContain(MARKER);
  });

  it('an upload after the key expires fails, and the retention job deletes the key at the expiry', async () => {
    const file = sealSessionFile(sessionWith('x'), await newKey(h.alice.cookie), 'portal');
    const { rows } = await h.pg.query<{ purge_after: Date; expires_at: Date }>(
      'select k.purge_after, c.expires_at from browser_upload_keys k join browser_upload_codes c using (code_hash)',
    );
    expect(rows[0]!.purge_after).toEqual(rows[0]!.expires_at);
    clock.shift(30 * 60_000 + 1);
    refusedFile(await upload(h.alice.cookie, file));
    await runRetention({ db: h.store.db, contributions: [browserContribution], batchSize: 100, maxRuntimeMs: 60_000, clock, out: () => {} });
    expect(await keys()).toEqual([]);
  });

  it('an upload to a different connection fails, and the key stays for its own connection', async () => {
    const publicKey = await newKey(h.alice.cookie);
    refusedFile(await upload(h.alice.cookie, sealSessionFile(sessionWith('x'), publicKey, 'portal'), 'crm-web'));
    // A file that names the other connection does not decrypt for it either.
    refusedFile(await upload(h.alice.cookie, sealSessionFile(sessionWith('x', 'crm.example.test'), publicKey, 'crm-web'), 'crm-web'));
    expect(await keys()).toHaveLength(1);
    expect((await upload(h.alice.cookie, sealSessionFile(sessionWith('x'), publicKey, 'portal'))).statusCode).toBe(200);
  });

  it('a changed file fails, and the key is used', async () => {
    const publicKey = await newKey(h.alice.cookie);
    const file = sealSessionFile(sessionWith('x'), publicKey, 'portal');
    const bytes = Buffer.from(file.ciphertext, 'base64url');
    bytes[0] = bytes[0]! ^ 1;
    const changed: SessionFile = { ...file, ciphertext: bytes.toString('base64url') };
    refusedFile(await upload(h.alice.cookie, changed));
    expect(await keys()).toEqual([]);
    refusedFile(await upload(h.alice.cookie, file));
    expect((await browser.sessions.read('portal')).state).toBeNull();

    // A file with a different connection field, or a file that is not a session file.
    const other = sealSessionFile(sessionWith('x'), await newKey(h.alice.cookie), 'portal');
    refusedFile(await upload(h.alice.cookie, { ...other, connection: 'crm-web', tag: Buffer.alloc(16).toString('base64url') }));
    refusedFile(await upload(h.alice.cookie, { ...other, format: 'other' }));
  });

  it('a person who is not the owner or an administrator gets 403, and the key stays', async () => {
    await setOwner(h.bob.id);
    expect((await call('POST', '/v1/browser-connections/crm-web/session-file-keys', { cookie: h.bob.cookie })).statusCode).toBe(403);
    const file = sealSessionFile(sessionWith('x'), await newKey(h.bob.cookie), 'portal');
    await setOwner(h.alice.id);
    const refused = await upload(h.bob.cookie, file);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toMatchObject({ error: { code: 'permission_denied' } });
    expect(await keys()).toHaveLength(1);
  });

  it('an upload with no worker is 503, and the key and the code stay valid', async () => {
    const file = sealSessionFile(sessionWith('x'), await newKey(h.alice.cookie), 'portal');
    check = () => Promise.reject(new ZelkovaError('source_unavailable', 'The worker is down.', { reason: 'connection_failed' }));
    expect((await upload(h.alice.cookie, file)).statusCode).toBe(503);
    expect(await keys()).toHaveLength(1);
    check = async (state) => state;
    expect((await upload(h.alice.cookie, file)).statusCode).toBe(200);
    expect(await keys()).toEqual([]);
  });

  it('a session file key does not work as an upload code of the command', async () => {
    const publicKey = await newKey(h.alice.cookie);
    expect((await call('GET', '/v1/browser-connections/portal', { code: publicKey })).statusCode).toBe(401);
    expect((await call('GET', '/v1/browser-connections/portal', { code: `zbu_${publicKey}` })).statusCode).toBe(401);
  });
});

describe('the session at rest and the port', () => {
  it('the raw row holds no cookie value, and session_enc decrypts only with its own EncContext', async () => {
    await browser.connections.upload(session(h.alice.id), 'portal', sessionWith(MARKER));
    const { rows } = await h.pg.query<Record<string, unknown>>('select * from browser_connections where name = $1', ['portal']);
    const raw = rows[0]!;
    for (const value of Object.values(raw)) {
      const text = value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : JSON.stringify(value);
      expect(text).not.toContain(MARKER);
    }
    const blob = Buffer.from(raw['session_enc'] as Uint8Array);
    const own = await h.store.crypto.decrypt(blob, { table: 'browser_connections', column: 'session_enc', rowId: 'portal' });
    expect(JSON.stringify(own)).toContain(MARKER);
    await expect(h.store.crypto.decrypt(blob, { table: 'browser_connections', column: 'session_enc', rowId: 'crm-web' })).rejects.toThrow();
  });

  it('keeps only the state of the allowed origins', async () => {
    await browser.connections.upload(session(h.alice.id), 'portal', {
      cookies: [
        { name: 'a', value: '1', domain: '.example.test' },
        { name: 'b', value: '2', domain: 'portal.example.test' },
        { name: 'c', value: '3', domain: 'tracker.test' },
      ],
      origins: [
        { origin: 'https://portal.example.test', localStorage: [{ name: 'k', value: 'v' }] },
        { origin: 'https://tracker.test', localStorage: [{ name: 'k', value: 'v' }] },
      ],
    });
    const read = await browser.sessions.read('portal');
    expect(read.state?.cookies.map((cookie) => cookie['name'])).toEqual(['a', 'b']);
    expect(read.state?.origins.map((entry) => entry.origin)).toEqual(['https://portal.example.test']);
  });

  it('of two writes with version 4, the first one wins with version 5, and the second one gets conflict', async () => {
    await browser.connections.upload(session(h.alice.id), 'portal', sessionWith('start'));
    await h.pg.query(`update browser_connections set session_version = 4 where name = 'portal'`);
    expect(await browser.sessions.write('portal', sessionWith('first'), 4)).toEqual({ version: 5 });
    await expect(browser.sessions.write('portal', sessionWith('second'), 4)).rejects.toMatchObject({ code: 'conflict' });
    const read = await browser.sessions.read('portal');
    expect(read?.version).toBe(5);
    expect(JSON.stringify(read?.state)).toContain('first');
    // The lost write writes a conflict entry that names the connection (#410).
    await h.logger.flush();
    const { rows } = await h.pg.query<{ meta: Record<string, string> }>(`select meta from logs where kind = 'conflict'`);
    expect(rows.map((row) => row.meta['connection'])).toContain('portal');
  });

  it('markExpired and markActive change the status only while the version is the same', async () => {
    await browser.connections.upload(session(h.alice.id), 'portal', sessionWith('x'));
    const status = async () => (await h.pg.query(`select status from browser_connections where name = 'portal'`)).rows[0];
    await browser.sessions.markExpired('portal', 0);
    expect(await status()).toEqual({ status: 'active' });
    await browser.sessions.markExpired('portal', 1);
    expect(await status()).toEqual({ status: 'expired' });
    await browser.sessions.markActive('portal', 1);
    expect(await status()).toEqual({ status: 'active' });
    // After a log out (#410), markActive leaves needs-login.
    await browser.sessions.markExpired('portal', 1);
    await browser.connections.logOut(session(h.alice.id), 'portal');
    await browser.sessions.markActive('portal', 1);
    expect(await status()).toEqual({ status: 'needs-login' });
  });

  it('browser.maxDownloadBytes is 100 MiB by default and refuses a value below 1', () => {
    expect(resolveBrowserSettings().maxDownloadBytes).toBe(100 * 1024 * 1024);
    expect(resolveBrowserSettings({ maxDownloadBytes: 5 }).maxDownloadBytes).toBe(5);
    expect(() => resolveBrowserSettings({ maxDownloadBytes: 0 })).toThrow(/browser.maxDownloadBytes/);
  });

  it('browser.workerIdleTimeout has no default, and browser.workerConnectTimeout is 30s by default (#806)', () => {
    expect(resolveBrowserSettings()).toMatchObject({ workerIdleTimeoutMs: undefined, workerConnectTimeoutMs: 30_000 });
    expect(resolveBrowserSettings({ workerIdleTimeout: '5m', workerConnectTimeout: '2m' })).toMatchObject({ workerIdleTimeoutMs: 300_000, workerConnectTimeoutMs: 120_000 });
    expect(() => resolveBrowserSettings({ workerIdleTimeout: '0s' })).toThrow(/browser.workerIdleTimeout/);
  });

  it('browser.workerMaxAge has no default (#807)', () => {
    expect(resolveBrowserSettings()).toMatchObject({ workerMaxAgeMs: undefined });
    expect(resolveBrowserSettings({ workerMaxAge: '50m' })).toMatchObject({ workerMaxAgeMs: 3_000_000 });
    expect(() => resolveBrowserSettings({ workerMaxAge: '0s' })).toThrow(/browser.workerMaxAge/);
  });

  it('a lease outside an operation is an internal error', async () => {
    await expect(browser.sessions.lease('portal', new AbortController().signal)).rejects.toMatchObject({ code: 'internal' });
  });

  it('no reply, admin entry or output line holds the session', async () => {
    await setOwner(h.bob.id);
    const replies: string[] = [];
    const save = await call('PUT', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie, body: sessionWith(MARKER) });
    replies.push(save.body);
    replies.push((await call('GET', '/v1/browser-connections', { cookie: h.bob.cookie })).body);
    replies.push((await call('GET', '/v1/browser-connections/portal', { cookie: h.bob.cookie })).body);
    // A state that fails the form check gives no cookie value in its error.
    replies.push((await call('PUT', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie, body: { cookies: [{ value: MARKER }], origins: [] } })).body);
    replies.push((await call('DELETE', '/v1/browser-connections/portal/session', { cookie: h.bob.cookie })).body);
    expect(replies.join('\n')).not.toContain(MARKER);
    await h.logger.flush();
    const logs = await h.access.scope(() => h.logger.query(session(h.alice.id), { limit: 200 }));
    const actions = logs.items.map((item) => item.meta?.['action']);
    expect(actions).toContain('browser.session-saved');
    expect(actions).toContain('browser.log-out');
    expect(JSON.stringify(logs.items)).not.toContain(MARKER);
    expect(JSON.stringify(h.lines)).not.toContain(MARKER);
  });
});

describe('the context leases', () => {
  const signal = () => new AbortController().signal;
  const pending = <T>(promise: Promise<T>) => {
    const state = { done: false, error: undefined as unknown };
    promise.then(
      () => (state.done = true),
      (error: unknown) => {
        state.done = true;
        state.error = error;
      },
    );
    return state;
  };
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('with maxContexts 1, a second lease waits for the release; without one, it fails after queueTimeout', async () => {
    // The test clock jumps, and the holder renews its lease on the timers of Node.js. So the
    // queue timeout is shorter than the lease TTL, and the jump does not end the live lease.
    await startBrowser({ queueTimeout: '30s', leaseTtl: '60s' });
    const first = await browser.acquire('portal', 'operation', signal());
    const second = browser.acquire('portal', 'operation', signal());
    const state = pending(second);
    await tick(300);
    expect(state.done).toBe(false);
    await first.release();
    const lease = await second;
    // The notice of the release woke the wait before the next try of one second.
    const third = browser.acquire('portal', 'operation', signal());
    const thirdState = pending(third);
    clock.shift(30_001);
    await tick(1_500);
    expect(thirdState.done).toBe(true);
    expect(thirdState.error).toMatchObject({ code: 'source_unavailable', details: { reason: 'context_limit', connection: 'portal' } });
    await lease.release();
    expect((await h.pg.query('select id from browser_leases')).rows).toEqual([]);
  });

  it('after browser.leaseTtl, the lease of an instance that stopped ends', async () => {
    await h.pg.query(
      `insert into browser_leases (id, connection, purpose, instance_id, expires_at) values ($1, 'portal', 'operation', 'stopped', $2)`,
      [ids('blz'), new Date(clock.now().getTime() + 60_000)],
    );
    const waiting = browser.acquire('portal', 'operation', signal());
    const state = pending(waiting);
    await tick(300);
    expect(state.done).toBe(false);
    clock.shift(60_001);
    const lease = await waiting;
    expect((await h.pg.query(`select instance_id from browser_leases`)).rows).toEqual([{ instance_id: 'test-instance' }]);
    await lease.release();
  });

  it('while a login view is open, a lease waits past queueTimeout and then reads the new session', async () => {
    // The lease TTL is longer than the jump of the test clock, so the lease does not expire.
    await startBrowser({ queueTimeout: '2m', leaseTtl: '5m', loginViewTimeout: '10m' });
    const view = await browser.acquire('portal', 'login-view', signal(), { accountId: h.alice.id });
    await expect(browser.acquire('portal', 'login-view', signal(), { accountId: h.bob.id })).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'busy' },
    });
    const waiting = browser.acquire('portal', 'operation', signal());
    const state = pending(waiting);
    clock.shift(3 * 60_000);
    await tick(1_500);
    expect(state.done).toBe(false);
    // The login view (#417) saves the session under its own lease. An upload fails at once while
    // the view is open (#632), so the test writes the session through the port.
    await browser.sessions.write('portal', sessionWith('after-login'), (await browser.sessions.read('portal')).version);
    await view.release();
    const lease = await waiting;
    expect(JSON.stringify((await browser.sessions.read('portal'))?.state)).toContain('after-login');
    await lease.release();
  });

  it('an abort of the signal ends the wait', async () => {
    const first = await browser.acquire('portal', 'operation', signal());
    const controller = new AbortController();
    const waiting = browser.acquire('portal', 'operation', controller.signal);
    controller.abort(new Error('step timeout'));
    await expect(waiting).rejects.toThrow('step timeout');
    await first.release();
  });

  it('a save of a session answers the re-login waits in its transaction, and wakes the runs after the commit', async () => {
    const events: string[] = [];
    browser.useRelogins({
      setRuleSource: () => {},
      async answer(connection, account, tx) {
        const row = await tx.selectFrom('browser_connections').select('status').where('name', '=', connection).executeTakeFirstOrThrow();
        events.push(`answer ${connection} ${account} ${row.status}`);
        return 0;
      },
      async wake(connection) {
        // Outside the transaction: the save committed already.
        const row = await h.store.db.selectFrom('browser_connections').select('status').where('name', '=', connection).executeTakeFirstOrThrow();
        events.push(`wake ${connection} ${row.status}`);
      },
    });
    await browser.connections.upload(session(h.alice.id), 'portal', sessionWith('x'));
    expect(events).toEqual([`answer portal ${h.alice.id} active`, 'wake portal active']);
  });

  it('the rule of a re-login wait: the owner, the administrators, retry for a newer session, or null', async () => {
    let source: ReloginRuleSource | undefined;
    browser.useRelogins({ setRuleSource: (given) => (source = given), answer: async () => 0, wake: async () => {} });
    const rule = (name: string, version: number | null) => h.store.transaction((tx) => source!(name, version, tx));

    expect(await rule('not-declared', 0)).toBeNull();
    // A connection with no owner sends its wait to the administrators.
    expect(await rule('portal', 0)).toEqual({ permission: 'zelkova:adapters', humanOnly: true });
    await h.pg.query(`update browser_connections set owner_id = $1 where name = 'portal'`, [carol]);
    expect(await rule('portal', 0)).toEqual({ account: carol, humanOnly: true });
    expect(await rule('portal', null)).toEqual({ account: carol, humanOnly: true });
    // A suspended owner cannot log in, so the administrators get the wait.
    await h.pg.query(`update accounts set status = 'suspended' where id = $1`, [carol]);
    try {
      expect(await rule('portal', 0)).toEqual({ permission: 'zelkova:adapters', humanOnly: true });
    } finally {
      await h.pg.query(`update accounts set status = 'active' where id = $1`, [carol]);
    }
    // A person saved version 1 after the check failed at version 0.
    await browser.connections.upload(session(h.alice.id), 'portal', sessionWith('x'));
    expect(await rule('portal', 0)).toBe('retry');
    expect(await rule('portal', 1)).toEqual({ account: carol, humanOnly: true });
  });
});
