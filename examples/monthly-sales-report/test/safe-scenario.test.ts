import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileSystemAdapter, ZelkovaModule } from '@zelkovajs/core';
import type { ModelRequest } from '@zelkovajs/adapter-kit/contracts';
import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import { createGcpKmsKeyProvider } from '@zelkovajs/key-gcp-kms';

// The fakes of the package tests: a fake Cloud KMS, a fake OpenAI-compatible runtime and
// a software passkey with a TOTP code generator. No test reaches a real service.
import { SoftPasskey, totpCode } from '../../../packages/core/test/identity/support/factors.js';
import { FAKE_TOKEN, startFakeKms } from '../../../packages/key-gcp-kms/test/support/fake-kms.js';
import type { FakeKms } from '../../../packages/key-gcp-kms/test/support/fake-kms.js';
import { startFakeOpenAI } from '../../../packages/model-openai/test/support/fake-openai.js';
import type { FakeOpenAI } from '../../../packages/model-openai/test/support/fake-openai.js';
import { appModuleOptions } from '../src/app.module.js';
import { crmAdapter } from './support/crm-adapter.js';
import { PASSWORD, send } from './support/http.js';
import type { HttpResponse, Session } from './support/http.js';
import { ScriptedModel } from './support/scripted-model.js';

// The milestone 5 scenario of WHITEPAPER.md, section Milestones: safe with real data. The
// test starts the application module of the example on a local port with
// `startTestInstance`. The model `private` is the real OpenAI-compatible adapter on a fake
// runtime. The hosted model `default` is a script that expects no call. The master key is
// in a fake Cloud KMS, through the real `gcp-kms` key provider. The database servers are
// PGlite. docs/milestones/5-safe-with-real-data.md runs the same scenario by hand.

const KEY = 'projects/zelkova-example/locations/europe-west3/keyRings/zelkova/cryptoKeys/master';
const LOCAL_MODEL = 'llama3.1';
const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 160,000. Hanbit came second.';
const BOB_DRAFT = '# Sales summary for us, 2026-11\n\nGlobex led the month with 91,000.';
const ANTHROPIC_KEY = 'sk-ant-scenario-0123456789abcdef';
/** The model price of `private` in the example: 0.5 USD for each million input tokens, 2 USD for each million output tokens. */
const ALICE_USAGE = { inputTokens: 20_000, outputTokens: 2_000 };
const ALICE_COST = 0.014;

let dir: string;
let mount: string;
let crmDb: PGlite;
let kms: FakeKms;
let runtime: FakeOpenAI;
let instance: TestInstance;
let owner: Session;
let alice: Session;
let bob: Session;
let ownerTotp: string;
let ownerId: string;
let aliceId: string;
let bobId: string;
const hostedRequests: ModelRequest[] = [];

/** The account ID and the invitation URL of a new account. */
async function invite(body: Record<string, unknown>): Promise<{ id: string; inviteUrl: string }> {
  const response = await send(owner, 'POST', '/v1/admin/accounts', body);
  expect(response.status).toBe(201);
  return { id: response.body.account.id as string, inviteUrl: response.body.inviteUrl as string };
}

/** Accepts an invitation with `PASSWORD`. Returns the response and the session of the browser. */
async function accept(inviteUrl: string): Promise<{ accepted: HttpResponse; session: Session }> {
  const session: Session = { url: instance.url, cookie: '' };
  const accepted = await send(session, 'POST', `/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`, { password: PASSWORD });
  return { accepted, session };
}

/** A password sign-in in a new browser session. */
async function signIn(email: string): Promise<{ response: HttpResponse; session: Session }> {
  const session: Session = { url: instance.url, cookie: '' };
  const response = await send(session, 'POST', '/auth/sign-in/email', { email, password: PASSWORD });
  return { response, session };
}

/**
 * Sends `request` with the cookies of `session`, and keeps each cookie that the response
 * does not replace, as a browser does. `send` keeps only the cookies of the response.
 */
async function withCookies(session: Session, request: () => Promise<HttpResponse>): Promise<HttpResponse> {
  const jar = new Map(session.cookie.split('; ').filter(Boolean).map((c) => [c.slice(0, c.indexOf('=')), c]));
  const before = session.cookie;
  const response = await request();
  if (session.cookie !== before) {
    for (const c of session.cookie.split('; ').filter(Boolean)) jar.set(c.slice(0, c.indexOf('=')), c);
  }
  session.cookie = [...jar.values()].filter((c) => !c.endsWith('=')).join('; ');
  return response;
}

/** The registration of a passkey at the enrollment, with the enrollment cookie of `session`. */
async function enrollPasskey(session: Session, key: SoftPasskey): Promise<HttpResponse> {
  const options = await withCookies(session, () => send(session, 'GET', '/auth/passkey/generate-register-options?context=enroll'));
  expect(options.status).toBe(200);
  return send(session, 'POST', '/auth/passkey/verify-registration', { response: key.register(options.body, instance.url), createSession: true });
}

/** A passkey sign-in in a new browser session. */
async function passkeySignIn(key: SoftPasskey): Promise<{ response: HttpResponse; session: Session }> {
  const session: Session = { url: instance.url, cookie: '' };
  const options = await send(session, 'GET', '/auth/passkey/generate-authenticate-options');
  expect(options.status).toBe(200);
  const response = await send(session, 'POST', '/auth/passkey/verify-authentication', { response: key.authenticate(options.body, instance.url) });
  return { response, session };
}

/** Reads the run as `session` until `done` is true for it, for up to 10 seconds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the run fields that it checks.
async function runUntil(session: Session, runId: string, done: (run: Record<string, any>) => boolean) {
  const end = Date.now() + 10_000;
  for (;;) {
    const run = (await send(session, 'GET', `/v1/runs/${runId}`)).body;
    if (done(run) || Date.now() > end) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Starts the report as `session`, and waits until the run waits or ends. */
async function startReport(session: Session, input: Record<string, unknown>) {
  const started = await send(session, 'POST', '/v1/workflows/monthly-sales-report/runs', { input });
  expect(started.status).toBe(202);
  return runUntil(session, started.body.id as string, (run) => ['waiting', 'succeeded', 'failed', 'cancelled'].includes(run.status as string));
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-m5-'));
  mount = await mkdtemp(join(tmpdir(), 'zelkova-m5-reports-'));
  crmDb = await PGlite.create();
  await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));
  kms = await startFakeKms();
  kms.addKey(KEY);
  // A runtime such as Ollama: it lists the model, and it accepts each request with no key.
  runtime = await startFakeOpenAI([{ id: LOCAL_MODEL, object: 'model', owned_by: 'library' }], null);

  // The application module of the example, with the embedded crm database and a script in
  // place of the hosted model. The model `private` stays the model of the example.
  const options = appModuleOptions(FileSystemAdapter.configure({ mount }));
  @ZelkovaModule({
    ...options,
    adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) },
    models: {
      ...options.models,
      default: ScriptedModel.configure({ turns: [], onRequest: (request) => hostedRequests.push(request) }),
    },
  })
  class ScenarioModule {}

  // The rule that asks each administrator for a second factor is on, as by default.
  instance = await startTestInstance(ScenarioModule, {
    cwd: dir,
    consoleRoot: null,
    env: { ZELKOVA__APP__PRIVATE_MODEL__BASE_URL: runtime.baseUrl, ZELKOVA__APP__PRIVATE_MODEL__MODEL: LOCAL_MODEL },
    masterKeyProvider: createGcpKmsKeyProvider({ keyRef: KEY, endpoint: kms.endpoint, auth: { getAccessToken: async () => FAKE_TOKEN } }),
    // The secret store outside Zelkova holds the key of the hosted model.
    secretStore: fakeSecretStore({ 'op://Zelkova/anthropic/credential': ANTHROPIC_KEY }),
  });

  // The owner accepts the invitation, and enrolls TOTP before the first session.
  const invited = await instance.app.modules()!.identity.createOwner({ email: 'owner@example.com', displayName: 'Owner' });
  ownerId = invited.account.id;
  const { accepted, session } = await accept(invited.inviteUrl);
  expect(accepted.body).toEqual({ enroll: true });
  owner = session;
  const totp = await withCookies(owner, () => send(owner, 'POST', '/auth/enroll/totp', { password: PASSWORD }));
  expect(totp.status).toBe(200);
  ownerTotp = totp.body.totpURI as string;
  expect((await send(owner, 'POST', '/auth/enroll/totp/verify', { code: totpCode(ownerTotp) })).status).toBe(200);
  expect((await send(owner, 'GET', '/v1/me')).status).toBe(200);

  // The owner invites Alice and Bob with their roles, as on the People page. Both are members.
  const aliceInvite = await invite({ email: 'alice@example.com', displayName: 'Alice', appRoles: ['sales-analyst'] });
  const bobInvite = await invite({ email: 'bob@example.com', displayName: 'Bob', appRoles: ['report-approver'] });
  aliceId = aliceInvite.id;
  bobId = bobInvite.id;
  alice = (await accept(aliceInvite.inviteUrl)).session;
  bob = (await accept(bobInvite.inviteUrl)).session;

  // The owner stores the reference of the key of the hosted model. Step 6 looks for the key in the database.
  expect(
    (await send(owner, 'PUT', '/v1/admin/secrets/model.anthropic', { kind: 'model', ref: 'op://Zelkova/anthropic/credential' })).status,
  ).toBe(204);
}, 60_000);

afterAll(async () => {
  await instance?.close();
  await crmDb?.close();
  await runtime?.close();
  await kms?.close();
  await rm(dir, { recursive: true, force: true });
  await rm(mount, { recursive: true, force: true });
});

describe('milestone 5 scenario: safe with real data', () => {
  it('step 1: the CRM context restricts its data to the self-hosted model', async () => {
    const contexts = await send(owner, 'GET', '/v1/admin/contexts');
    expect(contexts.status).toBe(200);
    const crm = (contexts.body.contexts as Array<{ name: string; restrictedModels: string[] | null }>).find((c) => c.name === 'crm');
    expect(crm?.restrictedModels).toEqual(['private']);

    const models = (await send(owner, 'GET', '/v1/admin/models')).body.items as Array<{ name: string; kind: string; available: boolean }>;
    expect(models.find((m) => m.name === 'private')).toMatchObject({ kind: 'openai', available: true });
  });

  it('step 2: Zelkova refuses a run that reads the CRM data and then asks the hosted model', async () => {
    // #region restricted-test
    const run = await startReport(alice, { month: '2026-11', region: 'kr', model: 'default' });

    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'model_not_allowed', step: 'draft-report/turn-1' });
    expect(run.error.message).toContain('crm');
    expect(run.error.message).toContain('private');
    expect(run.restrictedModels).toEqual(['private']);
    expect(run.restrictedContexts).toEqual([{ name: 'crm', models: ['private'] }]);
    // #endregion restricted-test
    // The hosted model got no request, and the self-hosted model got none either.
    expect(hostedRequests).toEqual([]);
    expect(runtime.received()).toEqual([]);
  });

  it("step 3: Alice's monthly budget runs out, and Zelkova refuses her next model call", async () => {
    // The owner gives each account 20 USD for each month, and Alice 0.01 USD.
    expect((await send(owner, 'PUT', '/v1/admin/budgets/account/*', { limitUsd: 20 })).status).toBe(204);
    expect((await send(owner, 'PUT', `/v1/admin/budgets/account/${aliceId}`, { limitUsd: 0.01 })).status).toBe(204);

    // The self-hosted model drafts the report, and Bob approves it.
    runtime.reply({ kind: 'text', text: DRAFT, usage: ALICE_USAGE });
    const run = await startReport(alice, { month: '2026-11', region: 'kr' });
    expect(run.status).toBe('waiting');
    expect(run.wait.question).toContain(DRAFT);
    expect(JSON.stringify(runtime.received()[0])).toContain('billing@acme.example');
    const answered = await send(bob, 'POST', `/v1/runs/${run.id}/answer`, { waitId: run.wait.id, value: { approve: true } });
    expect(answered.status).toBe(200);
    expect((await runUntil(alice, run.id as string, (r) => r.status === 'succeeded')).result).toEqual({ status: 'published', path: 'monthly/kr/2026-11.md' });

    // The draft spent more than the limit of Alice.
    const usage = (await send(owner, 'GET', '/v1/admin/usage?groupBy=account')).body.items as Array<{ key: string; costUsd: number }>;
    expect(usage.find((row) => row.key === aliceId)?.costUsd).toBeCloseTo(ALICE_COST, 6);

    // The next run of Alice reads the sales, and the LLM provider refuses the draft.
    const refused = await startReport(alice, { month: '2026-11', region: 'kr' });
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatchObject({ code: 'budget_exceeded', step: 'draft-report/turn-1' });
    expect(refused.error.message).toContain('account');
    expect(runtime.received()).toHaveLength(1);
  });

  it("step 4: Bob's runs go on", async () => {
    // The owner also makes Bob a sales analyst, so that he can start the report.
    expect((await send(owner, 'PUT', `/v1/admin/accounts/${bobId}/roles/sales-analyst`)).status).toBe(204);

    runtime.reply({ kind: 'text', text: BOB_DRAFT, usage: { inputTokens: 1_000, outputTokens: 200 } });
    const run = await startReport(bob, { month: '2026-11', region: 'us' });
    expect(run.status).toBe('waiting');
    expect(run.wait.question).toContain(BOB_DRAFT);
    expect(runtime.received()).toHaveLength(2);

    // Bob cannot approve his own report, and nobody else is a report approver. He cancels it.
    expect((await send(bob, 'POST', `/v1/runs/${run.id}/cancel`, {})).status).toBe(200);
    expect((await runUntil(bob, run.id as string, (r) => r.status === 'cancelled')).status).toBe('cancelled');
  });

  it('step 5: administrators must sign in with a passkey or a second factor', async () => {
    // The password of the owner starts no session. The TOTP code then starts it.
    const password = await signIn('owner@example.com');
    expect(password.response.body).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    expect((await send(password.session, 'GET', '/v1/me')).status).toBe(401);
    const verified = await withCookies(password.session, () => send(password.session, 'POST', '/auth/two-factor/verify-totp', { code: totpCode(ownerTotp) }));
    expect(verified.status).toBe(200);
    expect((await send(password.session, 'GET', '/v1/me')).body.account.id).toBe(ownerId);

    // A new administrator gets no session from the invitation. She enrolls a passkey first.
    const dana = await invite({ email: 'dana@example.com', displayName: 'Dana', systemRole: 'admin' });
    const { accepted, session } = await accept(dana.inviteUrl);
    expect(accepted.body).toEqual({ enroll: true });
    expect((await send(session, 'GET', '/v1/me')).status).toBe(401);
    const key = new SoftPasskey();
    expect((await enrollPasskey(session, key)).status).toBe(200);
    expect((await send(session, 'GET', '/v1/me')).body.account.id).toBe(dana.id);

    // Her password alone starts no session. Her passkey does.
    const refused = await signIn('dana@example.com');
    expect(refused.response.status).toBe(403);
    expect(refused.response.body.code).toBe('passkey_required');
    expect((await send(refused.session, 'GET', '/v1/me')).status).toBe(401);
    const signedIn = await passkeySignIn(key);
    expect(signedIn.response.status).toBe(200);
    expect((await send(signedIn.session, 'GET', '/v1/me')).body.account.id).toBe(dana.id);

    // A member still signs in with a password only.
    const member = await signIn('alice@example.com');
    expect(member.response.status).toBe(200);
    expect((await send(member.session, 'GET', '/v1/me')).body.account.id).toBe(aliceId);
  });

  it('step 6: a raw copy of the database holds no data key and no run data in plain text', async () => {
    const db = instance.app.modules()!.store.db;

    // A dump of each table, row by row, as pg_dump would write it. A bytea value is hex.
    const tables = await sql<{ schema: string; name: string }>`
      select table_schema as schema, table_name as name from information_schema.tables
      where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`.execute(db);
    expect(tables.rows.map((t) => t.name)).toEqual(expect.arrayContaining(['runs', 'logs', 'data_keys', 'secrets']));
    let dump = '';
    for (const table of tables.rows) {
      const rows = await sql<{ row: string }>`select t::text as row from ${sql.table(`${table.schema}.${table.name}`)} t`.execute(db);
      dump += `${table.schema}.${table.name}\n${rows.rows.map((r) => r.row).join('\n')}\n`;
    }
    const hex = (text: string | Buffer): string => Buffer.from(text).toString('hex');
    // The dump holds the plain columns, for example the email of an account.
    expect(dump).toContain('alice@example.com');

    // The data key: the fake KMS received each data key in plain text, and the table holds only its wrap.
    const dataKeys = kms.log.filter((call) => call.method === 'encrypt').map((call) => Buffer.from(call.body['plaintext'] ?? '', 'base64'));
    expect(dataKeys.length).toBeGreaterThan(0);
    const stored = await sql<{ wrapped_key: Buffer; master_key_provider: string; master_key_ref: string }>`select * from data_keys`.execute(db);
    expect(stored.rows.length).toBe(dataKeys.length);
    for (const row of stored.rows) expect(row).toMatchObject({ master_key_provider: 'gcp-kms', master_key_ref: KEY });
    for (const dataKey of dataKeys) {
      expect(dump).not.toContain(hex(dataKey));
      expect(dump).not.toContain(dataKey.toString('base64'));
    }

    // The run data: the input, the CRM rows of the model messages, the draft and the logged data.
    // The API shows each of them, so the instance holds them, but only in encrypted form.
    for (const text of ['2026-11', 'Hanbit', 'billing@acme.example', 'Acme led the month with 160,000', 'Globex led the month', ANTHROPIC_KEY]) {
      expect(dump).not.toContain(text);
      expect(dump).not.toContain(hex(text));
    }
  });
});
