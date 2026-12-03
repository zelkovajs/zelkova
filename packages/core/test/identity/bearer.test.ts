import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId, Caller, GrantId } from '../../src/contracts/index.js';
import { GRANT_USE_INTERVAL_MS } from '../../src/identity/index.js';
import { newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { API, CLIENT_ID, MCP, PASSWORD, attachAccess, claimsOf, flow, testTransport } from './support/oauth.js';

// SPECS.md, section Identity, part "Authenticating a request": `Authenticator.bearer`
// for the access tokens of client grants.

const ROLES = { analyst: ['crm:read', 'reports:run'] } as const;

interface Harness extends IdentityHarness {
  clock: StepClock;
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

/** Alice is the owner. Bob is a member and an analyst. The clock of identity starts now. */
async function open(): Promise<Harness> {
  const clock = stepClock();
  const h = await newIdentityHarness({ clientMetadataFetch: testTransport, clock });
  await attachAccess(h, ROLES);
  const owner = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(owner.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  const alice = session(owner.account.id);
  const invited = await h.identity.admin.invite(alice, { email: 'bob@example.com', displayName: 'Bob', appRoles: ['analyst'] });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(invited.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  harness = { ...h, clock, alice, bob: session(invited.account.id) };
  return harness;
}

/** An access token of Bob for the resource, through the full flow. */
async function bobToken(h: Harness, resource: string, permissions: unknown = ['crm:read', 'reports:run']): Promise<string> {
  const { tokens } = await flow(h, resource, { email: 'bob@example.com', permissions, prompt: 'consent' });
  return tokens.access_token;
}

async function grantRow(h: Harness): Promise<{ id: string; last_used_at: Date | null }> {
  const { rows } = await h.pg.query<{ id: string; last_used_at: Date | null }>(
    'select id, last_used_at from client_grants where account_id = $1 and revoked_at is null',
    [h.bob.accountId],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe('Authenticator.bearer', () => {
  it('gives a grant caller for a token of the resource, without grantScope when the scope is all', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    const caller = await h.identity.authenticate.bearer(token, 'mcp');
    const grant = await grantRow(h);
    expect(caller).toEqual({
      accountId: h.bob.accountId,
      accountKind: 'person',
      via: { kind: 'grant', grantId: grant.id as GrantId, clientName: 'Test MCP client' },
    });
  });

  it('gives grantScope from the scope of the grant', async () => {
    const h = await open();
    const token = await bobToken(h, API, ['crm:read']);
    const caller = await h.identity.authenticate.bearer(token, 'api');
    expect(caller.grantScope).toEqual(new Set(['crm:read']));
  });

  it('acceptance 7: refuses a token of the other resource, in both directions', async () => {
    const h = await open();
    const api = await bobToken(h, API);
    const mcp = await bobToken(h, MCP);
    await expect(h.identity.authenticate.bearer(api, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.authenticate.bearer(mcp, 'api')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.authenticate.bearer(api, 'api')).resolves.toMatchObject({ accountId: h.bob.accountId });
  });

  it('accepts an expired token for 60 seconds of clock leeway, and refuses it after', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    // Better Auth sets `exp` from the real time at the issue. A slow setup moves the real
    // time away from the start of the step clock, so the test moves the clock to `exp`.
    const exp = (claimsOf(token).exp as number) * 1000;
    h.clock.advance(exp + 30_000 - h.clock.now().getTime());
    await expect(h.identity.authenticate.bearer(token, 'mcp')).resolves.toMatchObject({ accountId: h.bob.accountId });
    h.clock.advance(35_000);
    await expect(h.identity.authenticate.bearer(token, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('refuses a token with a bad signature, an opaque token and a token of an unknown key', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    const [header, payload, signature] = token.split('.') as [string, string, string];
    const flipped = `${signature.slice(0, -2)}${signature.endsWith('AA') ? 'BB' : 'AA'}`;
    const unknownKey = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(header, 'base64url').toString()), kid: 'nope' })).toString(
      'base64url',
    );
    for (const bad of [`${header}.${payload}.${flipped}`, 'opaque-token-value', `${unknownKey}.${payload}.${signature}`]) {
      await expect(h.identity.authenticate.bearer(bad, 'mcp'), bad).rejects.toMatchObject({ code: 'unauthenticated' });
    }
  });

  it('accepts at once a token of the first key, after an unknown key ID read the empty key table', async () => {
    const h = await open();
    expect((await h.pg.query('select id from auth_jwks')).rows).toHaveLength(0);
    // A token of an unknown key reads the empty table and starts the reload interval.
    const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: 'nope' })).toString('base64url');
    await expect(h.identity.authenticate.bearer(`${header}.e30.c2ln`, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });
    // The token flow writes the first key. The check reloads at once, without a move of the clock.
    const token = await bobToken(h, MCP);
    await expect(h.identity.authenticate.bearer(token, 'mcp')).resolves.toMatchObject({ accountId: h.bob.accountId });
  });

  it('acceptance 6: refuses an unexpired token at once after a revoke of its grant', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    await h.identity.authenticate.bearer(token, 'mcp');
    const grant = await grantRow(h);
    await h.identity.grants.revoke(h.bob, grant.id as GrantId);
    await expect(h.identity.authenticate.bearer(token, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('acceptance 5: refuses the token of a suspended account, and accepts it again after reactivate', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    await h.identity.admin.suspend(h.alice, h.bob.accountId, 'left the team');
    await expect(h.identity.authenticate.bearer(token, 'mcp')).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'suspended' },
    });
    await h.identity.admin.reactivate(h.alice, h.bob.accountId);
    await expect(h.identity.authenticate.bearer(token, 'mcp')).resolves.toMatchObject({ accountId: h.bob.accountId });
  });

  it('sets last_used_at of the grant at most once a minute', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    expect((await grantRow(h)).last_used_at).toBeNull();

    await h.identity.authenticate.bearer(token, 'mcp');
    const first = (await grantRow(h)).last_used_at;
    expect(first).toEqual(h.clock.now());

    h.clock.advance(GRANT_USE_INTERVAL_MS - 1_000);
    await h.identity.authenticate.bearer(token, 'mcp');
    expect((await grantRow(h)).last_used_at).toEqual(first);

    h.clock.advance(1_000);
    await h.identity.authenticate.bearer(token, 'mcp');
    expect((await grantRow(h)).last_used_at).toEqual(h.clock.now());
  });

  it('refuses a token of a client without a grant for the account', async () => {
    const h = await open();
    const token = await bobToken(h, MCP);
    await h.pg.query('update client_grants set oauth_client_id = $1 where account_id = $2', [`${CLIENT_ID}-other`, h.bob.accountId]);
    await expect(h.identity.authenticate.bearer(token, 'mcp')).rejects.toMatchObject({ code: 'unauthenticated' });
  });
});
