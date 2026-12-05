import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId, Caller, ServiceCredentialId } from '../../src/contracts/index.js';
import { SERVICE_CREDENTIAL_MAX, identityContribution } from '../../src/identity/index.js';
import { runRetention } from '../../src/store/index.js';
import { newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { API, MCP, PASSWORD, attachAccess, claimsOf } from './support/oauth.js';

// SPECS.md, section Identity: service accounts, their client credentials, and
// `Authenticator.bearer` for a token of client credentials (decision 0004).

const ROLES = { reporter: ['reports:run'] } as const;

interface Harness extends IdentityHarness {
  clock: StepClock;
  /** The owner, in a session. */
  alice: Caller;
  /** A member without `zelkova:accounts`, in a session. */
  bob: Caller;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function session(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

async function open(): Promise<Harness> {
  const clock = stepClock();
  const h = await newIdentityHarness({ clock });
  await attachAccess(h, ROLES);
  const owner = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(owner.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  const alice = session(owner.account.id);
  const invited = await h.identity.admin.invite(alice, { email: 'bob@example.com', displayName: 'Bob' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(invited.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  harness = { ...h, clock, alice, bob: session(invited.account.id) };
  return harness;
}

/** A token request with HTTP Basic client authentication, as a CI job sends it. */
async function tokenRequest(
  h: Harness,
  clientId: string,
  clientSecret: string,
  fields: Record<string, string> = { grant_type: 'client_credentials', resource: API },
): Promise<Response> {
  const basic = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');
  return h.identity.httpHandler(
    new Request(`${API.replace('/v1', '')}/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
      body: new URLSearchParams(fields).toString(),
    }),
  );
}

async function accessToken(h: Harness, clientId: string, clientSecret: string, resource = API): Promise<string> {
  const response = await tokenRequest(h, clientId, clientSecret, { grant_type: 'client_credentials', resource });
  const body = (await response.json()) as { access_token?: string };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.access_token ?? '';
}

async function serviceAccount(h: Harness): Promise<AccountId> {
  const account = await h.identity.admin.createServiceAccount(h.alice, { serviceName: 'nightly-reports', displayName: 'Nightly reports', appRoles: ['reporter'] });
  return account.id;
}

describe('createServiceAccount', () => {
  it('creates an active service account with the system role member and an admin entry', async () => {
    const h = await open();
    const account = await h.identity.admin.createServiceAccount(h.alice, {
      serviceName: 'nightly-reports',
      displayName: 'Nightly reports',
      appRoles: ['reporter'],
    });
    expect(account).toMatchObject({
      kind: 'service',
      serviceName: 'nightly-reports',
      email: null,
      status: 'active',
      systemRole: 'member',
      appRoles: ['reporter'],
    });
    const { rows } = await h.pg.query<{ meta: Record<string, unknown> }>("select meta from logs where kind = 'admin' and meta->>'action' = 'account.create-service'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toMatchObject({ target: account.id, serviceName: 'nightly-reports' });
  });

  it('refuses a used service name, a bad name, an unknown role and a member', async () => {
    const h = await open();
    await serviceAccount(h);
    await expect(h.identity.admin.createServiceAccount(h.alice, { serviceName: 'nightly-reports', displayName: 'Again' })).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(h.identity.admin.createServiceAccount(h.alice, { serviceName: 'Bad Name', displayName: 'x' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(
      h.identity.admin.createServiceAccount(h.alice, { serviceName: 'other', displayName: 'x', appRoles: ['nope'] }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(h.identity.admin.createServiceAccount(h.bob, { serviceName: 'other', displayName: 'x' })).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });
});

describe('service credentials', () => {
  it('issues a client with only client_credentials, and the token gives a service-credentials caller', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const credential = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    expect(credential.id.startsWith('svc_')).toBe(true);

    const token = await accessToken(h, credential.clientId, credential.clientSecret);
    const claims = claimsOf(token);
    expect(claims.sub).toBe(credential.clientId);
    expect(claims.azp).toBe(credential.clientId);
    expect(claims.aud).toBe(API);

    await expect(h.identity.authenticate.bearer(token, 'api')).resolves.toEqual({
      accountId,
      accountKind: 'service',
      via: { kind: 'service-credentials' },
    });
    // A token of `/v1` fails on `/mcp`.
    await expect(h.identity.authenticate.bearer(token, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });

    // The client cannot use the authorization code grant, and a wrong secret fails.
    const code = await tokenRequest(h, credential.clientId, credential.clientSecret, {
      grant_type: 'authorization_code',
      code: 'x',
      redirect_uri: 'http://localhost/callback',
      code_verifier: 'x'.repeat(43),
    });
    expect(((await code.json()) as { error: string }).error).toBe('unauthorized_client');
    const wrong = await tokenRequest(h, credential.clientId, 'wrong');
    expect(wrong.status).toBe(401);
  });

  it('sets last_used_at at most once a minute', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const credential = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    const token = await accessToken(h, credential.clientId, credential.clientSecret);
    const usedAt = async (): Promise<number | undefined> => {
      const { rows } = await h.pg.query<{ last_used_at: Date | null }>('select last_used_at from service_credentials where id = $1', [credential.id]);
      return rows[0]?.last_used_at?.getTime();
    };
    expect(await usedAt()).toBeUndefined();
    await h.identity.authenticate.bearer(token, 'api');
    const first = await usedAt();
    expect(first).toBe(h.clock.now().getTime());
    h.clock.advance(30_000);
    await h.identity.authenticate.bearer(token, 'api');
    expect(await usedAt()).toBe(first);
    h.clock.advance(31_000);
    await h.identity.authenticate.bearer(token, 'api');
    expect(await usedAt()).toBe(h.clock.now().getTime());
  });

  it('acceptance 15: a third credential fails with conflict; a revoked one fails and the other still works', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const one = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    const two = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    expect(SERVICE_CREDENTIAL_MAX).toBe(2);
    await expect(h.identity.admin.issueServiceCredential(h.alice, accountId)).rejects.toMatchObject({ code: 'conflict' });
    // The failed issue leaves no client behind.
    expect((await h.pg.query('select client_id from auth_oauth_clients')).rows).toHaveLength(2);

    const oneToken = await accessToken(h, one.clientId, one.clientSecret);
    const twoToken = await accessToken(h, two.clientId, two.clientSecret);
    await h.identity.admin.revokeServiceCredential(h.alice, one.id);
    await expect(h.identity.authenticate.bearer(oneToken, 'api')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.authenticate.bearer(twoToken, 'api')).resolves.toMatchObject({ accountId });
    // The revoked client gets no new token, and its client row is gone.
    expect((await tokenRequest(h, one.clientId, one.clientSecret)).status).not.toBe(200);
    expect((await h.pg.query('select client_id from auth_oauth_clients where client_id = $1', [one.clientId])).rows).toHaveLength(0);
    // A revoke of a revoked credential changes nothing, and a new credential fits again.
    await h.identity.admin.revokeServiceCredential(h.alice, one.id);
    await expect(h.identity.admin.issueServiceCredential(h.alice, accountId)).resolves.toMatchObject({ clientId: expect.any(String) });
  });

  it('lists the active credentials, the newest first, with no secret, and refuses a person, an unknown account and a member', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    expect(await h.identity.admin.listServiceCredentials(h.alice, accountId)).toEqual([]);
    const one = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    h.clock.advance(1_000);
    const two = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    await h.identity.authenticate.bearer(await accessToken(h, one.clientId, one.clientSecret), 'api');
    const listed = await h.identity.admin.listServiceCredentials(h.alice, accountId);
    expect(listed.map((item) => item.id)).toEqual([two.id, one.id]);
    expect(listed[1]).toEqual({
      id: one.id,
      clientId: one.clientId,
      createdAt: expect.any(String),
      lastUsedAt: h.clock.now().toISOString(),
    });
    expect(listed[0]?.lastUsedAt).toBeNull();
    expect(JSON.stringify(listed)).not.toContain(one.clientSecret);
    await h.identity.admin.revokeServiceCredential(h.alice, one.id);
    expect((await h.identity.admin.listServiceCredentials(h.alice, accountId)).map((item) => item.id)).toEqual([two.id]);

    await expect(h.identity.admin.listServiceCredentials(h.alice, h.bob.accountId)).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(h.identity.admin.listServiceCredentials(h.alice, 'acc_nope' as AccountId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.admin.listServiceCredentials(h.bob, accountId)).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('acceptance 17: the client secret is in no table and no log entry after the issue', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const sessionsBefore = (await h.pg.query('select id from auth_sessions')).rows;
    const credential = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    await accessToken(h, credential.clientId, credential.clientSecret);
    await h.identity.admin.revokeServiceCredential(h.alice, credential.id);
    await h.logger.flush();
    const { rows: tables } = await h.pg.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
    );
    for (const { table_name } of tables) {
      const { rows } = await h.pg.query<{ found: boolean }>(
        `select exists (select 1 from "${table_name}" t where t::text like '%' || $1 || '%') as found`,
        [credential.clientSecret],
      );
      expect(rows[0]!.found, table_name).toBe(false);
    }
    expect(h.lines.some((line) => line.includes(credential.clientSecret))).toBe(false);
    // The session that the engine starts for the call to Better Auth is gone.
    expect((await h.pg.query('select id from auth_sessions')).rows).toEqual(sessionsBefore);
  });

  it('refuses a person account, an unknown account, a member and an OAuth client', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    await expect(h.identity.admin.issueServiceCredential(h.alice, h.bob.accountId)).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(h.identity.admin.issueServiceCredential(h.alice, 'acc_nope' as AccountId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.admin.issueServiceCredential(h.bob, accountId)).rejects.toMatchObject({ code: 'permission_denied' });
    const grantCaller: Caller = { ...h.alice, via: { kind: 'grant', grantId: 'grant_x' as never, clientName: 'x' } };
    await expect(h.identity.admin.issueServiceCredential(grantCaller, accountId)).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'session_required' },
    });
    await expect(h.identity.admin.revokeServiceCredential(h.alice, 'svc_nope' as ServiceCredentialId)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('refuses the token of a suspended service account, and accepts it again after reactivate', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const credential = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    const token = await accessToken(h, credential.clientId, credential.clientSecret);
    await h.identity.admin.suspend(h.alice, accountId, 'paused');
    await expect(h.identity.authenticate.bearer(token, 'api')).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'suspended' },
    });
    await h.identity.admin.reactivate(h.alice, accountId);
    await expect(h.identity.authenticate.bearer(token, 'api')).resolves.toMatchObject({ accountId });
  });

  it('refuses a token of a client whose ID matches no credential', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const credential = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    const token = await accessToken(h, credential.clientId, credential.clientSecret, MCP);
    // SPECS allows the MCP resource for a service account.
    await expect(h.identity.authenticate.bearer(token, 'mcp')).resolves.toMatchObject({ via: { kind: 'service-credentials' } });
    await h.pg.query('delete from service_credentials');
    await expect(h.identity.authenticate.bearer(token, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('deletes a revoked credential one year after revoked_at, and keeps an active one', async () => {
    const h = await open();
    const accountId = await serviceAccount(h);
    const one = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    const two = await h.identity.admin.issueServiceCredential(h.alice, accountId);
    await h.identity.admin.revokeServiceCredential(h.alice, one.id);
    const { rows } = await h.pg.query<{ revoked_at: Date; purge_after: Date }>(
      'select revoked_at, purge_after from service_credentials where id = $1',
      [one.id],
    );
    const yearLater = new Date(rows[0]!.revoked_at);
    yearLater.setUTCFullYear(yearLater.getUTCFullYear() + 1);
    expect(rows[0]!.purge_after.getTime()).toBe(yearLater.getTime());

    const retain = (now: Date) =>
      runRetention({
        db: h.store.db,
        contributions: [identityContribution],
        batchSize: 1_000,
        maxRuntimeMs: 60_000,
        clock: { ...stepClock(now), now: () => now },
        out: () => {},
      });
    await retain(new Date(yearLater.getTime() - 24 * 60 * 60 * 1_000));
    expect((await h.pg.query('select id from service_credentials')).rows).toHaveLength(2);
    await retain(new Date(yearLater.getTime() + 60_000));
    expect((await h.pg.query('select id from service_credentials')).rows).toEqual([{ id: two.id }]);
  });
});
