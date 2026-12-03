import { afterEach, describe, expect, it } from 'vitest';

import type { RunningAccess } from '../../src/access/index.js';
import type { AccountId, Caller, GrantId } from '../../src/contracts/index.js';
import { identityContribution } from '../../src/identity/index.js';
import { runRetention } from '../../src/store/index.js';
import { PUBLIC_URL, cookiesOf, newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness } from './support/harness.js';
import {
  CLIENT_ID,
  MCP,
  PASSWORD,
  attachAccess,
  authorizePath,
  clientRequest,
  consent,
  flow,
  locationOf,
  pkce,
  refresh,
  testTransport,
} from './support/oauth.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const ROLES = {
  analyst: ['crm:read', 'reports:run'],
  approver: ['reports:approve'],
} as const;

interface Harness extends IdentityHarness {
  access: RunningAccess;
  alice: Caller;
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

/** Alice is the owner and an analyst. Bob is a member and an analyst. */
async function open(): Promise<Harness> {
  const h = await newIdentityHarness({ clientMetadataFetch: testTransport });
  const access = await attachAccess(h, ROLES);
  const owner = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice', appRoles: ['analyst'] });
  const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(owner.inviteUrl)}`, { body: { password: PASSWORD } });
  expect(accepted.status).toBe(200);
  const alice = session(owner.account.id);
  const invited = await h.identity.admin.invite(alice, { email: 'bob@example.com', displayName: 'Bob', appRoles: ['analyst'] });
  const bobAccepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(invited.inviteUrl)}`, { body: { password: PASSWORD } });
  expect(bobAccepted.status).toBe(200);
  harness = { ...h, access, alice, bob: session(invited.account.id) };
  return harness;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string, params: unknown[] = []): Promise<any[]> {
  return (await h.pg.query(query, params)).rows;
}

/** The authorization request and the sign-in, up to the consent page. */
async function consentPage(h: IdentityHarness, email = 'alice@example.com'): Promise<{ page: URL; cookie: string }> {
  const authorized = await clientRequest(
    h,
    'GET',
    authorizePath({
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: 'http://127.0.0.1:43117/callback', scope: 'zelkova offline_access',
      state: 's', code_challenge: pkce().challenge, code_challenge_method: 'S256', resource: MCP,
    }),
  );
  const signedIn = await send(h.identity, 'POST', '/auth/sign-in/email', {
    body: { email, password: PASSWORD, oauth_query: locationOf(authorized).search.slice(1) },
  });
  expect(signedIn.status).toBe(200);
  const page = new URL(((await signedIn.json()) as { url: string }).url, PUBLIC_URL);
  expect(page.pathname).toBe('/consent');
  return { page, cookie: cookiesOf(signedIn) };
}

describe('the consent decision', () => {
  it('stores a grant with scope null when the person keeps each permission', async () => {
    const h = await open();
    await flow(h, MCP, { permissions: ['reports:run', 'crm:read'] });
    const stored = await rows(h, 'select account_id, oauth_client_id, client_name, scope from client_grants');
    expect(stored).toEqual([{ account_id: h.alice.accountId, oauth_client_id: CLIENT_ID, client_name: 'Test MCP client', scope: null }]);
    const [grant] = await h.identity.grants.list(h.alice, h.alice.accountId);
    expect(grant).toMatchObject({ clientId: CLIENT_ID, clientName: 'Test MCP client', scope: 'all', revokedAt: null, lastUsedAt: null });
    expect(grant!.id.startsWith('grant_')).toBe(true);
  });

  it('stores the ticked list when the person unticks one, and a later role does not widen it', async () => {
    const h = await open();
    await flow(h, MCP, { permissions: ['crm:read'] });
    expect(await rows(h, 'select scope from client_grants')).toEqual([{ scope: ['crm:read'] }]);

    await h.identity.admin.assignRole(h.alice, h.alice.accountId, 'approver');
    const held = await h.access.scope(() => h.access.effectivePermissions(h.alice));
    expect(held.has('reports:approve')).toBe(true);
    const [grant] = await h.identity.grants.list(h.alice, h.alice.accountId);
    expect(grant!.scope).toEqual(['crm:read']);
  });

  it('replaces the scope of the active grant at a second consent for the same client, and keeps one active grant', async () => {
    const h = await open();
    await flow(h, MCP, { permissions: ['crm:read'] });
    const [first] = await rows(h, 'select id from client_grants');
    await flow(h, MCP, { permissions: ['reports:run', 'crm:read'], prompt: 'consent' });
    const stored = await rows(h, 'select id, scope, revoked_at from client_grants');
    expect(stored).toEqual([{ id: first.id, scope: null, revoked_at: null }]);
  });

  it('refuses a consent without the list, with a permission that the account does not hold, or with a zelkova: permission', async () => {
    const h = await open();
    const { page, cookie } = await consentPage(h);
    for (const [name, permissions] of [
      ['no list', undefined],
      ['not a list', 'crm:read'],
      ['a value that is not a string', [42]],
      ['a permission that Alice does not hold', ['crm:read', 'reports:approve']],
      ['a zelkova: permission', ['zelkova:accounts']],
    ] as const) {
      const response = await consent(h, cookie, page, permissions);
      expect(response.status, name).toBe(400);
      expect(await response.json(), name).toMatchObject({ code: 'invalid_input' });
    }
    expect(await rows(h, 'select id from auth_oauth_consents')).toEqual([]);
    expect(await rows(h, 'select id from client_grants')).toEqual([]);

    // The same page still works with a right list.
    const accepted = await consent(h, cookie, page, ['crm:read']);
    expect(accepted.status).toBe(200);
    expect(await rows(h, 'select scope from client_grants')).toEqual([{ scope: ['crm:read'] }]);
  });

  it('writes no grant when the person denies, and needs no list for a denial', async () => {
    const h = await open();
    const { page, cookie } = await consentPage(h);
    const denied = await consent(h, cookie, page, undefined, false);
    expect(denied.status).toBe(200);
    expect(new URL(((await denied.json()) as { url: string }).url).searchParams.get('error')).toBe('access_denied');
    expect(await rows(h, 'select id from client_grants')).toEqual([]);
  });
});

describe('Grants', () => {
  it('revokes a grant: the refresh tokens and the consent go, a refresh fails, and an admin entry records it', async () => {
    const h = await open();
    const { tokens } = await flow(h, MCP, { permissions: ['crm:read'] });
    const [grant] = await h.identity.grants.list(h.alice, h.alice.accountId);
    expect((await rows(h, 'select id from auth_oauth_refresh_tokens')).length).toBe(1);

    await h.identity.grants.revoke(h.alice, grant!.id);
    const [stored] = await rows(h, 'select revoked_at, revoked_by from client_grants');
    expect(stored.revoked_at).not.toBeNull();
    expect(stored.revoked_by).toBe(h.alice.accountId);
    expect(await rows(h, 'select id from auth_oauth_refresh_tokens')).toEqual([]);
    expect(await rows(h, 'select id from auth_oauth_consents')).toEqual([]);
    const refused = await refresh(h, tokens.refresh_token);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'invalid_grant' });

    await h.logger.flush();
    const entries = await rows(h, "select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'grant.revoke'");
    expect(entries).toEqual([
      {
        account_id: h.alice.accountId,
        meta: { action: 'grant.revoke', target: grant!.id, account: h.alice.accountId, client: CLIENT_ID, before: 'active', after: 'revoked' },
      },
    ]);

    // A second revoke changes nothing. The list keeps the revoked grant.
    await h.identity.grants.revoke(h.alice, grant!.id);
    const [listed] = await h.identity.grants.list(h.alice, h.alice.accountId);
    expect(listed!.revokedAt).not.toBeNull();

    // The next authorization shows the consent page again, and the consent makes a new grant.
    await flow(h, MCP, { permissions: ['crm:read', 'reports:run'] });
    const all = await rows(h, 'select scope, revoked_at from client_grants order by created_at');
    expect(all.map((r) => r.revoked_at === null)).toEqual([false, true]);
    expect(all[1].scope).toBeNull();
  });

  it('does not let Bob list or revoke a grant of Alice', async () => {
    const h = await open();
    await flow(h, MCP, { permissions: ['crm:read'] });
    const [grant] = await h.identity.grants.list(h.alice, h.alice.accountId);

    await expect(h.identity.grants.list(h.bob, h.alice.accountId)).rejects.toMatchObject({
      code: 'permission_denied',
      details: { missing: ['zelkova:accounts'] },
    });
    await expect(h.identity.grants.revoke(h.bob, grant!.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await rows(h, 'select revoked_at from client_grants')).toEqual([{ revoked_at: null }]);
    expect(await h.identity.grants.list(h.bob, h.bob.accountId)).toEqual([]);
  });

  it('lets an administrator with zelkova:accounts list and revoke the grant of a different account', async () => {
    const h = await open();
    await flow(h, MCP, { email: 'bob@example.com', permissions: ['crm:read'] });
    const [grant] = await h.identity.grants.list(h.alice, h.bob.accountId);
    expect(grant!.accountId).toBe(h.bob.accountId);
    await h.identity.grants.revoke(h.alice, grant!.id);
    expect(await rows(h, 'select revoked_by from client_grants')).toEqual([{ revoked_by: h.alice.accountId }]);
  });

  it('refuses a caller without a session with session_required', async () => {
    const h = await open();
    await flow(h, MCP, { permissions: ['crm:read'] });
    const [grant] = await h.identity.grants.list(h.alice, h.alice.accountId);
    const viaGrant: Caller = {
      accountId: h.alice.accountId,
      accountKind: 'person',
      via: { kind: 'grant', grantId: grant!.id, clientName: 'Test MCP client' },
      grantScope: new Set(['crm:read']),
    };
    const refused = { code: 'permission_denied', details: { reason: 'session_required' } };
    await expect(h.identity.grants.list(viaGrant, h.alice.accountId)).rejects.toMatchObject(refused);
    await expect(h.identity.grants.revoke(viaGrant, grant!.id)).rejects.toMatchObject(refused);
  });

  it('answers not_found for an unknown grant', async () => {
    const h = await open();
    await expect(h.identity.grants.revoke(h.alice, 'grant_unknown' as GrantId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.grants.revoke(h.alice, 'acc_x' as GrantId)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('the retention of client grants', () => {
  it('deletes a revoked grant one year after revoked_at, and keeps an active grant', async () => {
    const h = await open();
    await flow(h, MCP, { permissions: ['crm:read'] });
    await flow(h, MCP, { email: 'bob@example.com', permissions: ['crm:read'] });
    const [grant] = await h.identity.grants.list(h.alice, h.alice.accountId);
    await h.identity.grants.revoke(h.alice, grant!.id);
    const [revoked] = await rows(h, 'select revoked_at, purge_after from client_grants where id = $1', [grant!.id]);
    const yearLater = new Date(revoked.revoked_at);
    yearLater.setUTCFullYear(yearLater.getUTCFullYear() + 1);
    expect(revoked.purge_after.getTime()).toBe(yearLater.getTime());

    const retain = (now: Date) =>
      runRetention({
        db: h.store.db,
        contributions: [identityContribution],
        batchSize: 1_000,
        maxRuntimeMs: 60_000,
        clock: { ...stepClock(now), now: () => now },
        out: () => {},
      });
    await retain(new Date(yearLater.getTime() - DAY_MS));
    expect((await rows(h, 'select id from client_grants')).length).toBe(2);
    const result = await retain(new Date(yearLater.getTime() + 60_000));
    expect(result.targets.find((t) => t.table === 'client_grants')).toMatchObject({ deleted: 1 });
    expect(await rows(h, 'select account_id from client_grants')).toEqual([{ account_id: h.bob.accountId }]);
  });
});
