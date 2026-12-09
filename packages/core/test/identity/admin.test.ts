import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId, Caller, GrantId } from '../../src/contracts/index.js';
import { createAccess, defineRoles } from '../../src/access/index.js';
import type { RunningAccess } from '../../src/access/index.js';
import type { SystemRole } from '../../src/identity/index.js';
import { declared } from '../access/support/fakes.js';
import { cookiesOf, newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness } from './support/harness.js';

const PASSWORD = 'correct horse battery';
const roles = defineRoles({ analyst: ['crm:read'], support: ['crm:read'] });

interface Harness extends IdentityHarness {
  access: RunningAccess;
  /** The active owner Alice, in a session. */
  alice: Caller;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function session(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

async function open(options: Parameters<typeof newIdentityHarness>[0] = {}): Promise<Harness> {
  const h = await newIdentityHarness(options);
  const access = await createAccess({
    roles,
    declared: declared({ 'crm:read': ['tool:crm-search'] }),
    identity: h.identity.roles,
    logger: h.logger,
    secrets: h.store.secrets,
    out: () => {},
  });
  h.identity.attachAccess(access);
  const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const accepted = await accept(h, inviteUrl);
  expect(accepted.status).toBe(200);
  harness = { ...h, access, alice: session(account.id) };
  return harness;
}

function accept(h: IdentityHarness, inviteUrl: string, password = PASSWORD): Promise<Response> {
  return send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password } });
}

function signIn(h: IdentityHarness, email: string, password = PASSWORD): Promise<Response> {
  return send(h.identity, 'POST', '/auth/sign-in/email', { body: { email, password } });
}

/** Invites a person and accepts the invitation. Returns the caller and the session cookie. */
async function activePerson(
  h: Harness,
  name: string,
  systemRole: SystemRole = 'member',
): Promise<{ caller: Caller; cookie: string }> {
  const { account, inviteUrl } = await h.identity.admin.invite(h.alice, {
    email: `${name}@example.com`,
    displayName: name,
    systemRole,
  });
  const accepted = await accept(h, inviteUrl);
  expect(accepted.status).toBe(200);
  return { caller: session(account.id), cookie: cookiesOf(accepted) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string): Promise<any[]> {
  return (await h.pg.query(query)).rows;
}

/** The meta of each admin entry that an account wrote, oldest first. */
async function adminEntries(h: IdentityHarness, actor: AccountId): Promise<Record<string, unknown>[]> {
  const found = await rows(h, `select meta from logs where kind = 'admin' and account_id = '${actor}' order by id`);
  return found.map((r) => r.meta as Record<string, unknown>);
}

describe('identity admin: acceptance tests', () => {
  it('acceptance 1: a person that invite made accepts with a password, is active, has a session, and the URL then returns not_found', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.admin.invite(h.alice, { email: 'Bob@Example.com ', displayName: 'Bob' });
    expect(account).toMatchObject({ kind: 'person', email: 'bob@example.com', status: 'invited', systemRole: 'member' });

    const accepted = await accept(h, inviteUrl);
    expect(accepted.status).toBe(200);
    expect((await h.identity.accounts.get(account.id)).status).toBe('active');
    expect(await h.identity.authenticate.session(new Headers({ cookie: cookiesOf(accepted) }))).toEqual(session(account.id));
    expect((await send(h.identity, 'GET', `/auth/invite/${tokenOf(inviteUrl)}`)).status).toBe(404);
  });

  it('acceptance 5: a suspension ends the session of the account, and a new session works after reactivate', async () => {
    const h = await open();
    const { caller: bob, cookie } = await activePerson(h, 'bob');
    const events: AccountId[] = [];
    h.identity.on('account.suspended', (id) => events.push(id));

    await h.identity.admin.suspend(h.alice, bob.accountId, 'left the team');
    expect(events).toEqual([bob.accountId]);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
    expect(await rows(h, `select id from auth_sessions where user_id = '${bob.accountId}'`)).toEqual([]);

    // The next request of the account gets permission_denied with the reason.
    const refused = await signIn(h, 'bob@example.com');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'permission_denied', details: { reason: 'suspended' } });
    expect(await rows(h, `select id from auth_sessions where user_id = '${bob.accountId}'`)).toEqual([]);

    await h.identity.admin.reactivate(h.alice, bob.accountId);
    expect((await h.identity.accounts.get(bob.accountId)).status).toBe('active');
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
    const again = await signIn(h, 'bob@example.com');
    expect(again.status).toBe(200);
    expect(await h.identity.authenticate.session(new Headers({ cookie: cookiesOf(again) }))).toEqual(bob);
  });

  it('acceptance 17: a token of invite or reissueInvite appears in no table, log entry or API response', async () => {
    const h = await open();
    const invited = await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob', appRoles: ['analyst'] });
    const reissued = await h.identity.admin.reissueInvite(h.alice, invited.account.id);
    const tokens = [tokenOf(invited.inviteUrl), tokenOf(reissued.inviteUrl)];
    expect(JSON.stringify(invited.account)).not.toContain(tokens[0]);

    const responses: Response[] = [];
    responses.push(await send(h.identity, 'GET', `/auth/invite/${tokens[0]}`));
    responses.push(await send(h.identity, 'GET', `/auth/invite/${tokens[1]}`));
    const accepted = await accept(h, reissued.inviteUrl);
    responses.push(accepted);
    responses.push(await send(h.identity, 'GET', '/auth/get-session', { cookie: cookiesOf(accepted) }));
    const listed = await h.identity.admin.listAccounts(h.alice, {});

    for (const token of tokens) {
      for (const response of responses) {
        expect(await response.clone().text()).not.toContain(token);
        for (const [, value] of response.headers) expect(value).not.toContain(token);
      }
      expect(JSON.stringify(listed)).not.toContain(token);
      const tables = await rows(h, "select table_name from information_schema.tables where table_schema = 'public'");
      for (const { table_name } of tables) {
        for (const { row } of await rows(h, `select t::text as row from "${table_name}" t`)) expect(row).not.toContain(token);
      }
    }
    const hashes = await rows(h, `select token_hash from invitations where account_id = '${invited.account.id}' order by id`);
    expect(hashes.map((r) => Buffer.from(r.token_hash).toString('hex'))).toEqual(
      tokens.map((t) => createHash('sha256').update(t).digest('hex')),
    );
    await h.logger.flush();
    for (const token of tokens) for (const line of h.lines) expect(line).not.toContain(token);
  });
});

describe('identity admin: invitations', () => {
  it('refuses an email that a different account uses, with conflict', async () => {
    const h = await open();
    await expect(h.identity.admin.invite(h.alice, { email: 'ALICE@example.com', displayName: 'A' })).rejects.toMatchObject({
      code: 'conflict',
    });
    await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob' });
    await expect(h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob' })).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('refuses a bad input with invalid_input', async () => {
    const h = await open();
    await expect(h.identity.admin.invite(h.alice, { email: 'no-at', displayName: 'X' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(h.identity.admin.invite(h.alice, { email: 'x@example.com', displayName: ' ' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(
      h.identity.admin.invite(h.alice, { email: 'x@example.com', displayName: 'X', appRoles: ['unknown'] }),
    ).rejects.toMatchObject({ code: 'invalid_input', details: { role: 'unknown' } });
    expect(await rows(h, "select id from accounts where email = 'x@example.com'")).toEqual([]);
  });

  it('gives the application roles of the invitation, with the actor as the assigner', async () => {
    const h = await open();
    const { account } = await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob', appRoles: ['support', 'analyst'] });
    expect(account.appRoles).toEqual(['analyst', 'support']);
    expect(await rows(h, `select assigned_by from role_assignments where account_id = '${account.id}'`)).toEqual([
      { assigned_by: h.alice.accountId },
      { assigned_by: h.alice.accountId },
    ]);
  });

  it('makes an invitation of invite and reissueInvite expire after identity.invitationTtl, and not before', async () => {
    const clock = stepClock(new Date('2026-11-26T09:00:00.000Z'));
    const h = await open({ settings: { invitationTtl: '2h' }, clock });
    const ttlMs = 2 * 60 * 60 * 1_000;
    const { account, inviteUrl } = await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob' });
    const expiry = async (): Promise<number> =>
      (await rows(h, `select max(expires_at) as at from invitations where account_id = '${account.id}'`))[0].at.getTime();
    expect(await expiry()).toBe(clock.now().getTime() + ttlMs);
    clock.advance(ttlMs - 1_000);
    expect((await send(h.identity, 'GET', `/auth/invite/${tokenOf(inviteUrl)}`)).status).toBe(200);
    clock.advance(1_000);
    expect((await send(h.identity, 'GET', `/auth/invite/${tokenOf(inviteUrl)}`)).status).toBe(404);
    expect((await accept(h, inviteUrl)).status).toBe(404);

    const reissued = await h.identity.admin.reissueInvite(h.alice, account.id);
    expect(await expiry()).toBe(clock.now().getTime() + ttlMs);
    clock.advance(ttlMs - 1_000);
    expect((await send(h.identity, 'GET', `/auth/invite/${tokenOf(reissued.inviteUrl)}`)).status).toBe(200);
    clock.advance(1_000);
    expect((await accept(h, reissued.inviteUrl)).status).toBe(404);
  });

  it('makes an old invitation URL return not_found after reissueInvite', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob' });
    const { inviteUrl: next } = await h.identity.admin.reissueInvite(h.alice, account.id);
    expect((await accept(h, inviteUrl)).status).toBe(404);
    expect((await accept(h, next)).status).toBe(200);
  });

  it('resets the password of an active account with reissueInvite, and ends its sessions', async () => {
    const h = await open();
    const { caller: bob, cookie } = await activePerson(h, 'bob');
    const { inviteUrl } = await h.identity.admin.reissueInvite(h.alice, bob.accountId);
    const accepted = await accept(h, inviteUrl, 'a brand new password');
    expect(accepted.status).toBe(200);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
    expect(await h.identity.authenticate.session(new Headers({ cookie: cookiesOf(accepted) }))).toEqual(bob);
    expect((await signIn(h, 'bob@example.com')).status).toBe(401);
    expect((await signIn(h, 'bob@example.com', 'a brand new password')).status).toBe(200);
    expect((await h.identity.accounts.get(bob.accountId)).status).toBe('active');
  });

  it('refuses reissueInvite for a suspended account, and an invitation of a suspended account returns not_found', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob' });
    await h.identity.admin.suspend(h.alice, account.id, 'not needed');
    expect((await accept(h, inviteUrl)).status).toBe(404);
    await expect(h.identity.admin.reissueInvite(h.alice, account.id)).rejects.toMatchObject({ code: 'conflict' });

    // The person never accepted an invitation, so reactivate makes the account invited again.
    await h.identity.admin.reactivate(h.alice, account.id);
    expect((await h.identity.accounts.get(account.id)).status).toBe('invited');
  });
});

describe('identity admin: roles', () => {
  it('assigns and removes an application role, and an assigned role does not change', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    await h.identity.admin.assignRole(h.alice, bob.accountId, 'analyst');
    await h.identity.admin.assignRole(h.alice, bob.accountId, 'analyst');
    expect((await h.identity.accounts.get(bob.accountId)).appRoles).toEqual(['analyst']);
    expect((await adminEntries(h, h.alice.accountId)).filter((m) => m.action === 'role.assign')).toEqual([
      { action: 'role.assign', target: bob.accountId, role: 'analyst', before: '', after: 'analyst' },
    ]);

    await h.identity.admin.removeRole(h.alice, bob.accountId, 'analyst');
    await h.identity.admin.removeRole(h.alice, bob.accountId, 'analyst');
    expect((await h.identity.accounts.get(bob.accountId)).appRoles).toEqual([]);
    expect((await adminEntries(h, h.alice.accountId)).filter((m) => m.action === 'role.remove')).toHaveLength(1);
  });

  it('refuses a role that the roles file does not define with invalid_input, but removes such a role', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    await expect(h.identity.admin.assignRole(h.alice, bob.accountId, 'removed')).rejects.toMatchObject({ code: 'invalid_input' });
    // A deploy removed the role from the roles file. The assignment stays.
    await h.pg.query(`insert into role_assignments (account_id, role) values ('${bob.accountId}', 'removed')`);
    await h.identity.admin.removeRole(h.alice, bob.accountId, 'removed');
    expect((await h.identity.accounts.get(bob.accountId)).appRoles).toEqual([]);
  });

  it('needs zelkova:roles', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    await expect(h.identity.admin.assignRole(bob, bob.accountId, 'analyst')).rejects.toMatchObject({
      code: 'permission_denied',
      details: { missing: ['zelkova:roles'] },
    });
    await expect(h.identity.admin.removeRole(bob, bob.accountId, 'analyst')).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('refuses an unknown account with not_found', async () => {
    const h = await open();
    const ghost = 'acc_01ARZ3NDEKTSV4RRFFQ69G5FAV' as AccountId;
    await expect(h.identity.admin.assignRole(h.alice, ghost, 'analyst')).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.admin.suspend(h.alice, ghost, 'x')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('identity admin: suspension', () => {
  it('refuses to suspend the last active owner with conflict, and suspends an owner when a second owner exists', async () => {
    const h = await open();
    await expect(h.identity.admin.suspend(h.alice, h.alice.accountId, 'test')).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'last_owner' },
    });
    const { caller: carol } = await activePerson(h, 'carol', 'owner');
    await h.identity.admin.suspend(h.alice, carol.accountId, 'test');
    expect((await h.identity.accounts.get(carol.accountId)).status).toBe('suspended');
  });

  it('needs zelkova:admins for an admin or owner target, and for an invitation of an administrator', async () => {
    const h = await open();
    const { caller: dave } = await activePerson(h, 'dave', 'admin');
    const { caller: erin } = await activePerson(h, 'erin', 'admin');
    const { caller: bob } = await activePerson(h, 'bob');
    const missing = { code: 'permission_denied', details: { missing: ['zelkova:admins'] } };

    await expect(h.identity.admin.suspend(dave, erin.accountId, 'x')).rejects.toMatchObject(missing);
    await expect(h.identity.admin.suspend(dave, h.alice.accountId, 'x')).rejects.toMatchObject(missing);
    await expect(h.identity.admin.reissueInvite(dave, erin.accountId)).rejects.toMatchObject(missing);
    await expect(
      h.identity.admin.invite(dave, { email: 'frank@example.com', displayName: 'Frank', systemRole: 'admin' }),
    ).rejects.toMatchObject(missing);

    // An administrator suspends and reactivates a member.
    await h.identity.admin.suspend(dave, bob.accountId, 'x');
    await h.identity.admin.reactivate(dave, bob.accountId);
    // An owner suspends and reactivates an administrator.
    await h.identity.admin.suspend(h.alice, erin.accountId, 'x');
    await expect(h.identity.admin.reactivate(dave, erin.accountId)).rejects.toMatchObject(missing);
    await h.identity.admin.reactivate(h.alice, erin.accountId);
  });

  it('needs zelkova:accounts', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    const { caller: carol } = await activePerson(h, 'carol');
    const missing = { code: 'permission_denied', details: { missing: ['zelkova:accounts'] } };
    await expect(h.identity.admin.suspend(bob, carol.accountId, 'x')).rejects.toMatchObject(missing);
    await expect(h.identity.admin.invite(bob, { email: 'x@example.com', displayName: 'X' })).rejects.toMatchObject(missing);
    await expect(h.identity.admin.listAccounts(bob, {})).rejects.toMatchObject(missing);
  });

  it('gives permission_denied with the reason suspended to a session that the account still holds', async () => {
    const h = await open();
    const { caller: bob, cookie } = await activePerson(h, 'bob');
    // A session row that the suspension did not delete, for example from a request at the same moment.
    await h.pg.query(`update accounts set status = 'suspended' where id = '${bob.accountId}'`);
    await expect(h.identity.authenticate.session(new Headers({ cookie }))).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'suspended' },
    });
  });

  it('does not emit the event for an account that is already suspended, or for a failed suspension', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    const events: AccountId[] = [];
    h.identity.on('account.suspended', (id) => events.push(id));
    h.identity.on('account.suspended', () => {
      throw new Error('a listener that fails');
    });
    await h.identity.admin.suspend(h.alice, bob.accountId, 'x');
    await h.identity.admin.suspend(h.alice, bob.accountId, 'x');
    await expect(h.identity.admin.suspend(h.alice, h.alice.accountId, 'x')).rejects.toMatchObject({ code: 'conflict' });
    expect(events).toEqual([bob.accountId]);
  });
});

describe('identity admin: the admin log', () => {
  it('writes one entry with the actor, the target and the value before and after for a change that commits', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    await h.identity.admin.suspend(h.alice, bob.accountId, 'left the team');
    await h.identity.admin.reactivate(h.alice, bob.accountId);
    const entries = await adminEntries(h, h.alice.accountId);
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'account.invite', target: bob.accountId, before: 'none', after: 'invited/member' }),
    );
    expect(entries).toContainEqual({ action: 'account.suspend', target: bob.accountId, before: 'active', after: 'suspended' });
    expect(entries).toContainEqual({ action: 'account.reactivate', target: bob.accountId, before: 'suspended', after: 'active' });
    // The reason is in the encrypted data, not in the meta.
    const [suspend] = await rows(h, "select data_enc from logs where meta->>'action' = 'account.suspend'");
    expect(suspend?.data_enc).not.toBeNull();
  });

  it('writes no entry for a change that fails', async () => {
    const h = await open();
    const before = await rows(h, "select id from logs where kind = 'admin'");
    await expect(h.identity.admin.suspend(h.alice, h.alice.accountId, 'x')).rejects.toMatchObject({ code: 'conflict' });
    await expect(h.identity.admin.invite(h.alice, { email: 'alice@example.com', displayName: 'A' })).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      h.identity.admin.invite(h.alice, { email: 'x@example.com', displayName: 'X', appRoles: ['unknown'] }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await rows(h, "select id from logs where kind = 'admin'")).toEqual(before);
  });
});

describe('identity admin: system roles', () => {
  it('acceptance 13: refuses to demote the last active owner with conflict, and demotes her when a second owner exists', async () => {
    const h = await open();
    await expect(h.identity.admin.setSystemRole(h.alice, h.alice.accountId, 'admin')).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'last_owner' },
    });
    expect((await h.identity.accounts.get(h.alice.accountId)).systemRole).toBe('owner');

    const { caller: carol } = await activePerson(h, 'carol', 'owner');
    await h.identity.admin.setSystemRole(h.alice, carol.accountId, 'member');
    expect((await h.identity.accounts.get(carol.accountId)).systemRole).toBe('member');
  });

  it('acceptance 14: refuses an administrator who is not an owner with permission_denied', async () => {
    const h = await open();
    const { caller: dave } = await activePerson(h, 'dave', 'admin');
    const { caller: bob } = await activePerson(h, 'bob');
    const missing = { code: 'permission_denied', details: { missing: ['zelkova:admins'] } };
    await expect(h.identity.admin.setSystemRole(dave, bob.accountId, 'admin')).rejects.toMatchObject(missing);
    await expect(h.identity.admin.setSystemRole(dave, dave.accountId, 'member')).rejects.toMatchObject(missing);
    await expect(h.identity.admin.setSystemRole(bob, bob.accountId, 'owner')).rejects.toMatchObject(missing);
    expect((await h.identity.accounts.get(bob.accountId)).systemRole).toBe('member');
  });

  it('refuses an owner without a session with the reason session_required', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    const grant: Caller = { ...h.alice, via: { kind: 'grant', grantId: 'grant_01ARZ3NDEKTSV4RRFFQ69G5FAV' as GrantId, clientName: 'C' } };
    await expect(h.identity.admin.setSystemRole(grant, bob.accountId, 'admin')).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'session_required' },
    });
  });

  it('ends each session of the account at a change to admin or owner, and no session at a change to member', async () => {
    const h = await open();
    const { caller: bob, cookie } = await activePerson(h, 'bob');
    await h.identity.admin.setSystemRole(h.alice, bob.accountId, 'admin');
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();

    const again = cookiesOf(await signIn(h, 'bob@example.com'));
    await h.identity.admin.setSystemRole(h.alice, bob.accountId, 'member');
    expect(await h.identity.authenticate.session(new Headers({ cookie: again }))).toEqual(bob);
    expect([...(await h.access.scope(() => h.access.effectivePermissions(bob)))]).not.toContain('zelkova:accounts');
  });

  it('lets an owner demote herself to admin when a second owner exists, and ends her session', async () => {
    const h = await open();
    await activePerson(h, 'carol', 'owner');
    const own = cookiesOf(await signIn(h, 'alice@example.com'));
    await h.identity.admin.setSystemRole(h.alice, h.alice.accountId, 'admin');
    expect((await h.identity.accounts.get(h.alice.accountId)).systemRole).toBe('admin');
    expect(await h.identity.authenticate.session(new Headers({ cookie: own }))).toBeNull();
  });

  it('writes one entry with the role before and after, and no entry for the same role or a failed change', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    await h.identity.admin.setSystemRole(h.alice, bob.accountId, 'member');
    await h.identity.admin.setSystemRole(h.alice, bob.accountId, 'owner');
    await h.identity.admin.setSystemRole(h.alice, bob.accountId, 'owner');
    await expect(h.identity.admin.setSystemRole(h.alice, bob.accountId, 'boss' as SystemRole)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect((await adminEntries(h, h.alice.accountId)).filter((m) => m.action === 'account.set-system-role')).toEqual([
      { action: 'account.set-system-role', target: bob.accountId, before: 'member', after: 'owner' },
    ]);
  });

  it('changes the role of an invited and of a suspended account, and a suspended owner is not the last active owner', async () => {
    const h = await open();
    const { account } = await h.identity.admin.invite(h.alice, { email: 'bob@example.com', displayName: 'Bob' });
    await h.identity.admin.setSystemRole(h.alice, account.id, 'admin');
    expect(await h.identity.accounts.get(account.id)).toMatchObject({ status: 'invited', systemRole: 'admin' });

    const { caller: carol } = await activePerson(h, 'carol', 'owner');
    await h.identity.admin.suspend(h.alice, carol.accountId, 'x');
    await h.identity.admin.setSystemRole(h.alice, carol.accountId, 'member');
    expect(await h.identity.accounts.get(carol.accountId)).toMatchObject({ status: 'suspended', systemRole: 'member' });
  });

  it('refuses admin or owner for a service account with invalid_input, and an unknown account with not_found', async () => {
    const h = await open();
    const service = await h.identity.admin.createServiceAccount(h.alice, { serviceName: 'ci', displayName: 'CI' });
    for (const role of ['admin', 'owner'] as const) {
      await expect(h.identity.admin.setSystemRole(h.alice, service.id, role)).rejects.toMatchObject({
        code: 'invalid_input',
        details: { field: 'role' },
      });
    }
    await h.identity.admin.setSystemRole(h.alice, service.id, 'member');
    expect((await h.identity.accounts.get(service.id)).systemRole).toBe('member');
    const ghost = 'acc_01ARZ3NDEKTSV4RRFFQ69G5FAV' as AccountId;
    await expect(h.identity.admin.setSystemRole(h.alice, ghost, 'admin')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('identity admin: listAccounts', () => {
  it('marks the factors of an owner and an administrator as required only while identity.requireMfaForAdmins is on', async () => {
    const required = async (h: Harness): Promise<Record<string, boolean | undefined>> =>
      Object.fromEntries((await h.identity.admin.listAccounts(h.alice, {})).items.map((a) => [a.displayName, a.factors?.required]));
    const ruled = await open({ settings: { requireMfaForAdmins: true } });
    await ruled.identity.admin.invite(ruled.alice, { email: 'ada@example.com', displayName: 'Ada', systemRole: 'admin' });
    await ruled.identity.admin.invite(ruled.alice, { email: 'mo@example.com', displayName: 'Mo' });
    expect(await required(ruled)).toEqual({ Alice: true, Ada: true, Mo: false });
    // `open` keeps one harness for `afterEach`, so the test closes this one first.
    await ruled.close();

    const free = await open();
    await free.identity.admin.invite(free.alice, { email: 'ada@example.com', displayName: 'Ada', systemRole: 'admin' });
    expect(await required(free)).toEqual({ Alice: false, Ada: false });
  });

  it('filters by status, kind and role, and pages with a cursor', async () => {
    const h = await open();
    const { caller: bob } = await activePerson(h, 'bob');
    const { account: carol } = await h.identity.admin.invite(h.alice, { email: 'carol@example.com', displayName: 'Carol', appRoles: ['analyst'] });
    await h.identity.admin.assignRole(h.alice, bob.accountId, 'analyst');
    await h.identity.admin.suspend(h.alice, bob.accountId, 'x');

    const ids = async (query: Parameters<typeof h.identity.admin.listAccounts>[1]): Promise<string[]> =>
      (await h.identity.admin.listAccounts(h.alice, query)).items.map((a) => a.id);
    expect(await ids({})).toEqual([h.alice.accountId, bob.accountId, carol.id]);
    expect(await ids({ status: 'invited' })).toEqual([carol.id]);
    expect(await ids({ status: 'suspended' })).toEqual([bob.accountId]);
    expect(await ids({ kind: 'service' })).toEqual([]);
    expect(await ids({ role: 'analyst' })).toEqual([bob.accountId, carol.id]);
    expect(await ids({ role: 'analyst', status: 'invited' })).toEqual([carol.id]);

    const first = await h.identity.admin.listAccounts(h.alice, { limit: 2 });
    expect(first.items.map((a) => a.id)).toEqual([h.alice.accountId, bob.accountId]);
    expect(first.items[1]?.appRoles).toEqual(['analyst']);
    expect(first.next).toBeDefined();
    const second = await h.identity.admin.listAccounts(h.alice, { limit: 2, cursor: first.next });
    expect(second).toEqual({ items: [expect.objectContaining({ id: carol.id, appRoles: ['analyst'] })] });

    await expect(h.identity.admin.listAccounts(h.alice, { cursor: 'bad' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(h.identity.admin.listAccounts(h.alice, { limit: 0 })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
