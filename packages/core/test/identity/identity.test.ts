import { createHash } from 'node:crypto';

import { betterAuth } from 'better-auth';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError, hasIdPrefix } from '../../src/contracts/index.js';
import type { AccountId } from '../../src/contracts/index.js';
import { migrate, runRetention } from '../../src/store/index.js';
import type { RetentionResult } from '../../src/store/index.js';

import { betterAuthOptions } from '../../src/identity/engine/better-auth.js';
import { resolveIdentitySettings } from '../../src/identity/settings.js';
import { createSignInLimit } from '../../src/identity/sign-in-limit.js';
import { AUTH_SECRET, OWNER_INVITATION_TTL_MS, SIGN_IN_LOCK_MS, identityContribution } from '../../src/identity/index.js';
import { PUBLIC_URL, cookiesOf, newIdentityHarness, noConsent, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness } from './support/harness.js';

const PASSWORD = 'correct horse battery';
const DAY_MS = 24 * 60 * 60 * 1_000;

let harness: IdentityHarness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function open(options: Parameters<typeof newIdentityHarness>[0] = {}): Promise<IdentityHarness> {
  harness = await newIdentityHarness(options);
  return harness;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string): Promise<any[]> {
  const result = await h.pg.query(query);
  return result.rows;
}

/** Creates the owner Alice and accepts her invitation. Returns her account ID and session cookie. */
async function activeAlice(h: IdentityHarness): Promise<{ accountId: AccountId; cookie: string }> {
  const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const response = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
  expect(response.status).toBe(200);
  return { accountId: account.id, cookie: cookiesOf(response) };
}

async function signIn(h: IdentityHarness, password: string, email = 'alice@example.com'): Promise<Response> {
  return send(h.identity, 'POST', '/auth/sign-in/email', { body: { email, password } });
}

describe('identity acceptance tests', () => {
  it('acceptance 1: an invited person accepts with a password, is active, has a session, and the URL then returns not_found', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    expect(account.status).toBe('invited');
    expect(inviteUrl.startsWith(`${PUBLIC_URL}/invite/`)).toBe(true);
    const token = tokenOf(inviteUrl);

    const shown = await send(h.identity, 'GET', `/auth/invite/${token}`);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toMatchObject({ email: 'alice@example.com', displayName: 'Alice' });

    const accepted = await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: PASSWORD } });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ accountId: account.id });

    expect((await h.identity.roles.roles(account.id)).status).toBe('active');
    const caller = await h.identity.authenticate.session(new Headers({ cookie: cookiesOf(accepted) }));
    expect(caller).toEqual({ accountId: account.id, accountKind: 'person', via: { kind: 'session' } });

    const again = await send(h.identity, 'GET', `/auth/invite/${token}`);
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ code: 'not_found' });
    const acceptAgain = await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: 'another long password' } });
    expect(acceptAgain.status).toBe(404);
  });

  it('acceptance 2: the sign-up endpoint is refused and no auth_users row exists', async () => {
    const h = await open();
    const response = await send(h.identity, 'POST', '/auth/sign-up/email', {
      body: { email: 'mallory@example.com', password: 'a very long password', name: 'Mallory' },
    });
    expect(response.status).toBe(404);

    // Without the path filter of the handler, Better Auth itself refuses the sign-up.
    const secret = await h.store.secrets.use(AUTH_SECRET);
    const deps = {
      store: h.store,
      logger: h.logger,
      clock: stepClock(),
      ids: () => {
        throw new Error('unused');
      },
      settings: resolveIdentitySettings({ publicUrl: PUBLIC_URL }),
    };
    const raw = betterAuth(betterAuthOptions({ deps, secret, signInLimit: createSignInLimit(deps), consent: noConsent }));
    await raw.$context;
    const direct = await raw.handler(
      new Request(`${PUBLIC_URL}/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PUBLIC_URL },
        body: JSON.stringify({ email: 'mallory@example.com', password: 'a very long password', name: 'Mallory' }),
      }),
    );
    expect(direct.status).toBeGreaterThanOrEqual(400);
    expect(direct.status).toBeLessThan(500);

    expect(await rows(h, 'select id from auth_users')).toEqual([]);
  });

  it('acceptance 17: an invitation token appears in no table, log entry or API response after it is first returned', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const token = tokenOf(inviteUrl);

    const responses: Response[] = [];
    responses.push(await send(h.identity, 'GET', `/auth/invite/${token}`));
    responses.push(await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: 'too short' } }));
    const accepted = await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: PASSWORD } });
    responses.push(accepted);
    const cookie = cookiesOf(accepted);
    responses.push(await send(h.identity, 'GET', `/auth/invite/${token}`));
    responses.push(await send(h.identity, 'GET', '/auth/get-session', { cookie }));
    responses.push(await signIn(h, PASSWORD));
    responses.push(await send(h.identity, 'POST', '/auth/sign-out', { cookie }));

    for (const response of responses) {
      expect(await response.text()).not.toContain(token);
      for (const [, value] of response.headers) expect(value).not.toContain(token);
    }

    // Each row of each table, as text. A bytea column shows as hexadecimal.
    const tables = await rows(
      h, "select table_name from information_schema.tables where table_schema = 'public'",
    );
    expect(tables.length).toBeGreaterThan(5);
    for (const { table_name } of tables) {
      const dump = await rows(h, `select t::text as row from "${table_name}" t`);
      for (const { row } of dump) expect(row).not.toContain(token);
    }

    // Only the SHA-256 of the token is stored.
    const [invitation] = await rows(h, 'select token_hash from invitations');
    expect(Buffer.from(invitation?.token_hash ?? []).equals(createHash('sha256').update(token).digest())).toBe(true);

    // The table dump above holds the admin entries. Standard output holds each entry as well.
    await h.logger.flush();
    for (const line of h.lines) expect(line).not.toContain(token);
    expect(h.lines.some((line) => line.includes(account.id))).toBe(true);
  });
});

describe('createOwner', () => {
  it('refuses while an active owner exists', async () => {
    const h = await open();
    await activeAlice(h);
    const refused = h.identity.createOwner({ email: 'bob@example.com', displayName: 'Bob' });
    await expect(refused).rejects.toBeInstanceOf(ZelkovaError);
    await expect(refused).rejects.toMatchObject({ code: 'conflict', details: { reason: 'owner_exists' } });
    expect(await rows(h, "select id from accounts where email = 'bob@example.com'")).toEqual([]);
  });

  it('creates an invited owner with an invitation valid for 24 hours, and writes an admin entry', async () => {
    const clock = stepClock(new Date('2026-11-26T09:00:00.000Z'));
    const h = await open({ clock });
    const { account, inviteUrl } = await h.identity.createOwner({ email: ' Alice@Example.COM ', displayName: ' Alice ' });
    expect(account).toMatchObject({
      kind: 'person',
      email: 'alice@example.com',
      displayName: 'Alice',
      status: 'invited',
      systemRole: 'owner',
      appRoles: [],
      serviceName: null,
      createdAt: '2026-11-26T09:00:00.000Z',
    });
    expect(hasIdPrefix(account.id, 'acc')).toBe(true);

    const [invitation] = await rows(
      h, 'select id, expires_at, created_by from invitations',
    );
    expect(hasIdPrefix(invitation?.id ?? '', 'inv')).toBe(true);
    expect(invitation?.expires_at.toISOString()).toBe(new Date(clock.now().getTime() + OWNER_INVITATION_TTL_MS).toISOString());
    expect(invitation?.created_by).toBeNull();

    const entries = await rows(h, "select kind, meta from logs where kind = 'admin'");
    expect(entries.map((e) => e.meta['action'])).toContain('account.create-owner');
    const entry = entries.find((e) => e.meta['action'] === 'account.create-owner');
    expect(entry?.meta).toMatchObject({ target: account.id, after: 'invited/owner' });

    const token = tokenOf(inviteUrl);
    clock.advance(OWNER_INVITATION_TTL_MS - 1_000);
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(200);
    clock.advance(1_000);
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(404);
    const late = await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: PASSWORD } });
    expect(late.status).toBe(404);
    expect(await rows(h, 'select id from auth_users')).toEqual([]);
  });

  it('runs again for an invited owner, and the new invitation replaces the old one', async () => {
    const h = await open();
    const first = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const second = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice Liddell' });
    expect(second.account.id).toBe(first.account.id);
    expect(second.account.displayName).toBe('Alice Liddell');
    expect((await send(h.identity, 'GET', `/auth/invite/${tokenOf(first.inviteUrl)}`)).status).toBe(404);
    expect((await send(h.identity, 'GET', `/auth/invite/${tokenOf(second.inviteUrl)}`)).status).toBe(200);
  });

  it('assigns the given application roles in the same transaction, and keeps them on a second run', async () => {
    const h = await open();
    const first = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice', appRoles: ['sales-analyst', 'sales-analyst'] });
    expect(first.account.appRoles).toEqual(['sales-analyst']);
    const second = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice', appRoles: ['approver', 'sales-analyst'] });
    expect(second.account.appRoles).toEqual(['approver', 'sales-analyst']);
    expect(await rows(h, 'select role, assigned_by from role_assignments order by role')).toEqual([
      { role: 'approver', assigned_by: null },
      { role: 'sales-analyst', assigned_by: null },
    ]);
    const entries = await rows(h, "select meta from logs where kind = 'admin' and meta->>'action' = 'account.create-owner'");
    expect(entries.map((e) => e.meta['roles']).sort()).toEqual(['approver,sales-analyst', 'sales-analyst']);
    await expect(h.identity.createOwner({ email: 'bob@example.com', displayName: 'Bob', appRoles: [' '] })).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('refuses an email that belongs to an account that is not invited, and a bad input', async () => {
    const h = await open();
    const { accountId } = await activeAlice(h);
    // Without an active owner, create-owner is the recovery path. It still cannot take an active account's email.
    await h.pg.query("update accounts set system_role = 'admin' where id = $1", [accountId]);
    await expect(h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' })).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'email_in_use' },
    });
    await expect(h.identity.createOwner({ email: 'not an email', displayName: 'X' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(h.identity.createOwner({ email: 'x@example.com', displayName: '  ' })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('invitations', () => {
  it('refuses a password shorter than 12 characters, and keeps the invitation open', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const token = tokenOf(inviteUrl);
    const short = await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: '12345678901' } });
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ code: 'invalid_input' });
    expect(short.headers.getSetCookie()).toEqual([]);
    expect((await h.identity.roles.roles(account.id)).status).toBe('invited');

    const exact = await send(h.identity, 'POST', `/auth/invite/${token}`, { body: { password: '123456789012' } });
    expect(exact.status).toBe(200);
  });

  it('gives the Better Auth user the account ID, and Zelkova IDs to the other rows', async () => {
    const h = await open();
    const { accountId } = await activeAlice(h);
    expect(await rows(h, 'select id, email, name from auth_users')).toEqual([
      { id: accountId, email: 'alice@example.com', name: 'Alice' },
    ]);
    const [credential] = await rows(
      h, 'select id, provider_id, password from auth_credentials',
    );
    expect(credential?.id).toMatch(/^cred_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(credential?.provider_id).toBe('credential');
    expect(credential?.password).not.toContain(PASSWORD);
    const [session] = await rows(h, 'select id from auth_sessions');
    expect(session?.id).toMatch(/^ses_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('finishes the job when a user row exists from an earlier request that stopped', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    // An earlier request created the user row and stopped before the transaction.
    await h.pg.query(
      "insert into auth_users (id, name, email, email_verified, created_at, updated_at) values ($1, 'Alice', 'alice@example.com', true, now(), now())",
      [account.id],
    );
    const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
    expect(accepted.status).toBe(200);
    expect((await h.identity.roles.roles(account.id)).status).toBe('active');
    expect((await signIn(h, PASSWORD)).status).toBe(200);
  });

  it('writes an admin entry when an invitation is accepted', async () => {
    const h = await open();
    const { accountId } = await activeAlice(h);
    const entries = await rows(
      h, "select account_id, meta from logs where kind = 'admin'",
    );
    const accepted = entries.find((e) => e.meta['action'] === 'invitation.accept');
    expect(accepted).toMatchObject({ account_id: accountId, meta: { target: accountId, before: 'invited', after: 'active' } });
  });
});

describe('sign-in and sessions', () => {
  it('signs in with email and password, and signs out', async () => {
    const h = await open();
    const { accountId } = await activeAlice(h);

    const response = await signIn(h, PASSWORD, 'Alice@Example.com');
    expect(response.status).toBe(200);
    const [setCookie] = response.headers.getSetCookie();
    expect(setCookie).toMatch(/; Max-Age=604800;/);
    expect(setCookie).toMatch(/; HttpOnly/);
    expect(setCookie).toMatch(/; Secure/);
    expect(setCookie).toMatch(/; SameSite=Lax/);
    const cookie = cookiesOf(response);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toMatchObject({ accountId });

    const before = await rows(h, 'select id from auth_sessions');
    const out = await send(h.identity, 'POST', '/auth/sign-out', { cookie });
    expect(out.status).toBe(200);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
    expect((await rows(h, 'select id from auth_sessions')).length).toBe(before.length - 1);
  });

  it('refuses a wrong password, an unknown email and an invited account', async () => {
    const h = await open();
    await activeAlice(h);
    expect((await signIn(h, 'not the right password')).status).toBe(401);
    expect((await signIn(h, PASSWORD, 'nobody@example.com')).status).toBe(401);
    await h.pg.query("update accounts set system_role = 'admin'");
    await h.identity.createOwner({ email: 'bob@example.com', displayName: 'Bob' });
    expect((await signIn(h, PASSWORD, 'bob@example.com')).status).toBe(401);
  });

  it('resolves null without a valid session cookie', async () => {
    const h = await open();
    await activeAlice(h);
    expect(await h.identity.authenticate.session(new Headers())).toBeNull();
    expect(await h.identity.authenticate.session(new Headers({ cookie: '__Secure-better-auth.session_token=forged.value' }))).toBeNull();
  });

  it('refuses a session of a suspended account', async () => {
    const h = await open();
    const { cookie } = await activeAlice(h);
    await h.pg.query("update accounts set status = 'suspended'");
    await expect(h.identity.authenticate.session(new Headers({ cookie }))).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'suspended' },
    });
  });

  // The Clock starts one year before the system time. So a test that passes reads
  // each session time from the Clock, and none from the system time.
  const PAST = new Date(Date.now() - 365 * DAY_MS);

  /** The expiry of the newest session row. */
  async function expiry(h: IdentityHarness): Promise<number> {
    const [row] = await rows(h, 'select expires_at from auth_sessions order by id desc limit 1');
    return row?.expires_at.getTime() ?? 0;
  }

  it('starts a session with the times of the Clock', async () => {
    const clock = stepClock(PAST);
    const h = await open({ clock });
    await activeAlice(h);
    clock.advance(60_000);
    await signIn(h, PASSWORD);
    const [row] = await rows(h, 'select created_at, updated_at, expires_at from auth_sessions order by id desc limit 1');
    expect(row.created_at.getTime()).toBe(clock.now().getTime());
    expect(row.updated_at.getTime()).toBe(clock.now().getTime());
    expect(row.expires_at.getTime()).toBe(clock.now().getTime() + 7 * DAY_MS);
  });

  it('ends a session when the Clock moves past 7 days', async () => {
    const clock = stepClock(PAST);
    const h = await open({ clock });
    await activeAlice(h);
    const cookie = cookiesOf(await signIn(h, PASSWORD));
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
    const before = await rows(h, 'select id from auth_sessions');

    clock.advance(7 * DAY_MS + 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
    // Identity deletes the expired row, so the HTTP handler finds no session either.
    expect(await rows(h, 'select id from auth_sessions')).toHaveLength(before.length - 1);
    const response = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    expect(await response.json()).toBeNull();
  });

  it('extends a session when the Clock moves past 1 day and the session is used', async () => {
    const clock = stepClock(PAST);
    const h = await open({ clock });
    await activeAlice(h);
    const start = clock.now().getTime();
    const cookie = cookiesOf(await signIn(h, PASSWORD));
    expect(await expiry(h)).toBe(start + 7 * DAY_MS);

    clock.advance(DAY_MS / 2);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
    expect(await expiry(h)).toBe(start + 7 * DAY_MS);

    clock.advance(DAY_MS / 2 + 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
    expect(await expiry(h)).toBe(start + 8 * DAY_MS + 60_000);

    // The first expiry has passed, and the extended session is still valid.
    clock.advance(6 * DAY_MS + 60 * 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();

    clock.advance(7 * DAY_MS);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
  });

  it('gives a new session cookie from Authenticator.session when it extends the session', async () => {
    const clock = stepClock(PAST);
    const h = await open({ clock });
    await activeAlice(h);
    const cookie = cookiesOf(await signIn(h, PASSWORD));

    // Within 1 day the session does not change, so no cookie comes back.
    clock.advance(DAY_MS / 2);
    const unchanged = new Headers();
    expect(await h.identity.authenticate.session(new Headers({ cookie }), unchanged)).not.toBeNull();
    expect(unchanged.getSetCookie()).toHaveLength(0);

    clock.advance(DAY_MS / 2 + 60_000);
    const extended = new Headers();
    expect(await h.identity.authenticate.session(new Headers({ cookie }), extended)).not.toBeNull();
    expect(await expiry(h)).toBe(clock.now().getTime() + 7 * DAY_MS);
    const [setCookie, ...rest] = extended.getSetCookie();
    expect(rest).toHaveLength(0);
    expect(setCookie).toMatch(/^__Secure-better-auth\.session_token=/);
    expect(setCookie).toMatch(/; Max-Age=604800;/);
    // The new cookie holds the same session, so the next request can use it.
    expect(await h.identity.authenticate.session(new Headers({ cookie: (setCookie ?? '').split(';')[0] ?? '' }))).not.toBeNull();

    // A call without response headers still extends the session and returns the caller.
    clock.advance(DAY_MS + 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
    expect(await expiry(h)).toBe(clock.now().getTime() + 7 * DAY_MS);
  });

  it('answers GET /auth/get-session with the Clock, and sends a new cookie when it extends the session', async () => {
    const clock = stepClock(PAST);
    const h = await open({ clock });
    const { accountId } = await activeAlice(h);
    const cookie = cookiesOf(await signIn(h, PASSWORD));

    const first = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ user: { id: accountId } });
    expect(first.headers.getSetCookie()).toHaveLength(0);

    clock.advance(DAY_MS + 60_000);
    const extended = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    const body = (await extended.json()) as { session: { expiresAt: string } };
    expect(new Date(body.session.expiresAt).getTime()).toBe(clock.now().getTime() + 7 * DAY_MS);
    expect(await expiry(h)).toBe(clock.now().getTime() + 7 * DAY_MS);
    const [setCookie] = extended.headers.getSetCookie();
    expect(setCookie).toMatch(/^__Secure-better-auth\.session_token=/);
    expect(setCookie).toMatch(/; Max-Age=604800;/);

    clock.advance(7 * DAY_MS + 60_000);
    const expired = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    expect(await expired.json()).toBeNull();
  });

  it('keeps 1 day without "remember me", and does not extend that session', async () => {
    const clock = stepClock(PAST);
    const h = await open({ clock });
    await activeAlice(h);
    const response = await send(h.identity, 'POST', '/auth/sign-in/email', {
      body: { email: 'alice@example.com', password: PASSWORD, rememberMe: false },
    });
    expect(response.status).toBe(200);
    const cookie = cookiesOf(response);
    expect(await expiry(h)).toBe(clock.now().getTime() + DAY_MS);

    clock.advance(DAY_MS - 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
    expect(await expiry(h)).toBe(clock.now().getTime() + 60_000);

    clock.advance(2 * 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).toBeNull();
  });
});

describe('the session token', () => {
  /** The session token in the signed session cookie: `<token>.<signature>`. */
  function sessionTokenOf(response: Response): string {
    const cookie = response.headers.getSetCookie().find((c) => c.startsWith('__Secure-better-auth.session_token='));
    const value = decodeURIComponent((cookie ?? '').split(';')[0]?.split('=')[1] ?? '');
    return value.split('.')[0] ?? '';
  }

  it('is in the Set-Cookie header and in no response body of /auth/*', async () => {
    const clock = stepClock();
    const h = await open({ clock });
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const path = `/auth/invite/${tokenOf(inviteUrl)}`;
    const bodies: string[] = [];

    const shown = await send(h.identity, 'GET', path);
    expect(shown.status).toBe(200);
    bodies.push(await shown.text());

    const accepted = await send(h.identity, 'POST', path, { body: { password: PASSWORD } });
    expect(accepted.status).toBe(200);
    const inviteToken = sessionTokenOf(accepted);
    expect(inviteToken).toMatch(/^[A-Za-z0-9]{16,}$/);
    expect(await accepted.json()).toEqual({ accountId: account.id });

    const signedIn = await signIn(h, PASSWORD);
    expect(signedIn.status).toBe(200);
    const token = sessionTokenOf(signedIn);
    expect(token).toMatch(/^[A-Za-z0-9]{16,}$/);
    const signInText = await signedIn.text();
    bodies.push(signInText);
    expect(JSON.parse(signInText)).toMatchObject({ user: { id: account.id } });
    expect(JSON.parse(signInText)).not.toHaveProperty('token');
    const cookie = cookiesOf(signedIn);

    // The hook answers a valid session. After 1 day it also extends the session.
    const session = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    const sessionText = await session.text();
    bodies.push(sessionText);
    expect(JSON.parse(sessionText)).toMatchObject({ user: { id: account.id }, session: { userId: account.id } });
    expect(JSON.parse(sessionText).session).not.toHaveProperty('token');
    clock.advance(DAY_MS + 60_000);
    const extended = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    expect(sessionTokenOf(extended)).toBe(token);
    bodies.push(await extended.text());

    const out = await send(h.identity, 'POST', '/auth/sign-out', { cookie });
    expect(out.status).toBe(200);
    bodies.push(await out.text());

    for (const body of bodies) {
      expect(body).not.toContain(token);
      expect(body).not.toContain(inviteToken);
    }
  });
});

describe('the limit of failed sign-ins', () => {
  it('refuses sign-ins for one email for 15 minutes after 10 failures within 15 minutes', async () => {
    const clock = stepClock();
    const h = await open({ clock });
    await activeAlice(h);
    for (let i = 0; i < 10; i++) {
      expect((await signIn(h, `wrong password ${i}`)).status).toBe(401);
      clock.advance(60_000);
    }
    const refused = await signIn(h, PASSWORD);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
    // The limit is for one email.
    expect((await signIn(h, 'wrong password', 'bob@example.com')).status).toBe(401);

    // The last failure was 1 minute before the refusal.
    clock.advance(SIGN_IN_LOCK_MS - 60_000 - 1_000);
    expect((await signIn(h, PASSWORD)).status).toBe(429);
    clock.advance(1_000);
    expect((await signIn(h, PASSWORD)).status).toBe(200);
  });

  it('does not count failures that are more than 15 minutes apart from the tenth', async () => {
    const clock = stepClock();
    const h = await open({ clock });
    await activeAlice(h);
    for (let i = 0; i < 10; i++) {
      expect((await signIn(h, `wrong password ${i}`)).status).toBe(401);
      clock.advance(2 * 60_000);
    }
    // The first and the tenth failure are 18 minutes apart.
    expect((await signIn(h, PASSWORD)).status).toBe(200);
  });

  it('takes its limit from identity.signIn.maxFailures', async () => {
    const h = await open({ settings: { signIn: { maxFailures: 2 } } });
    await activeAlice(h);
    expect((await signIn(h, 'wrong password 1')).status).toBe(401);
    expect((await signIn(h, PASSWORD)).status).toBe(200);
    expect((await signIn(h, 'wrong password 2')).status).toBe(401);
    expect((await signIn(h, PASSWORD)).status).toBe(429);
  });

  it('checks no more than identity.signIn.maxFailures passwords of parallel sign-ins for one email (#539)', async () => {
    const h = await open({ settings: { signIn: { maxFailures: 3 } } });
    await activeAlice(h);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn(h, `wrong password ${i}`)));
    const statuses = results.map((r) => r.status).sort();
    // A `401` is a checked password. The limit refuses each other request before the check.
    expect(statuses).toEqual([...Array<number>(3).fill(401), ...Array<number>(9).fill(429)]);
    expect((await signIn(h, PASSWORD)).status).toBe(429);
  });
});

describe('the auth secret', () => {
  it('is created by the first migrate as an internal secret that nobody can delete, and kept by later migrates', async () => {
    const h = await open();
    const [info] = (await h.store.secrets.list()).filter((s) => s.name === AUTH_SECRET);
    expect(info).toMatchObject({ kind: 'internal', usedBy: ['identity'] });
    const value = await h.store.secrets.use(AUTH_SECRET);
    expect(Buffer.from(value, 'base64')).toHaveLength(32);
    await expect(h.store.secrets.delete(AUTH_SECRET, 'acc_01JD3Q0000000000000000000A' as AccountId)).rejects.toMatchObject({
      code: 'conflict',
    });

    const { cookie } = await activeAlice(h);
    await migrate({ ...h.storeOptions, logger: h.logger });
    expect(await h.store.secrets.use(AUTH_SECRET)).toBe(value);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
  });
});

describe('roles', () => {
  it('reads the roles of an account and counts the assigned application roles', async () => {
    const h = await open();
    const { accountId } = await activeAlice(h);
    expect(await h.identity.roles.roles(accountId)).toEqual({ kind: 'person', status: 'active', systemRole: 'owner', appRoles: [] });
    await h.store.db
      .insertInto('role_assignments')
      .values([
        { account_id: accountId, role: 'sales-analyst', assigned_by: accountId },
        { account_id: accountId, role: 'report-approver', assigned_by: accountId },
      ])
      .execute();
    expect((await h.identity.roles.roles(accountId)).appRoles).toEqual(['report-approver', 'sales-analyst']);
    expect(await h.identity.roles.assignedAppRoles()).toEqual(
      new Map([
        ['report-approver', 1],
        ['sales-analyst', 1],
      ]),
    );
    await expect(h.identity.roles.roles('acc_01JD3Q0000000000000000000B' as AccountId)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('accounts', () => {
  it('reads one account with its fields and its application roles', async () => {
    const h = await open();
    const { accountId } = await activeAlice(h);
    await h.store.db
      .insertInto('role_assignments')
      .values({ account_id: accountId, role: 'sales-analyst', assigned_by: accountId })
      .execute();
    expect(await h.identity.accounts.get(accountId)).toEqual({
      id: accountId,
      kind: 'person',
      displayName: 'Alice',
      email: 'alice@example.com',
      serviceName: null,
      status: 'active',
      systemRole: 'owner',
      appRoles: ['sales-analyst'],
      createdAt: expect.any(String),
    });
    await expect(h.identity.accounts.get('acc_01JD3Q0000000000000000000B' as AccountId)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('httpHandler', () => {
  it('serves only the paths of milestone 1', async () => {
    const h = await open();
    const { cookie } = await activeAlice(h);
    for (const [method, path] of [
      ['POST', '/auth/update-user'],
      ['POST', '/auth/change-password'],
      ['POST', '/auth/request-password-reset'],
      ['GET', '/auth/list-sessions'],
      ['GET', '/auth/sign-in/email'],
      ['GET', '/v1/me'],
    ] as const) {
      const response = await send(h.identity, method, path, { cookie, body: method === 'POST' ? { name: 'Eve' } : undefined });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
    const session = await send(h.identity, 'GET', '/auth/get-session', { cookie });
    expect(session.status).toBe(200);
    expect(await sql`select name from auth_users`.execute(h.store.db)).toMatchObject({ rows: [{ name: 'Alice' }] });
  });
});

describe('retention', () => {
  /** Runs the retention job once with identity as its only contribution, at the time `now`. */
  async function retain(h: IdentityHarness, now: Date): Promise<RetentionResult> {
    return runRetention({
      db: h.store.db,
      contributions: [identityContribution],
      batchSize: 1_000,
      maxRuntimeMs: 60_000,
      clock: { ...stepClock(now), now: () => now },
      out: () => {},
    });
  }

  it('deletes an unused invitation 30 days after its expiry, and keeps it 29 days after', async () => {
    const h = await open();
    await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const [invitation] = await rows(h, 'select id, expires_at, purge_after from invitations');
    const expiresAt: Date = invitation.expires_at;
    expect(invitation.purge_after.getTime()).toBe(expiresAt.getTime() + 30 * DAY_MS);

    const kept = await retain(h, new Date(expiresAt.getTime() + 29 * DAY_MS));
    expect(kept.targets.find((t) => t.table === 'invitations')).toMatchObject({ deleted: 0, end: 'done' });
    expect(await rows(h, 'select id from invitations')).toHaveLength(1);

    const deleted = await retain(h, new Date(expiresAt.getTime() + 30 * DAY_MS + 60_000));
    expect(deleted.targets.find((t) => t.table === 'invitations')).toMatchObject({ deleted: 1, end: 'done' });
    expect(await rows(h, 'select id from invitations')).toHaveLength(0);
    // The job never deletes an account.
    expect(await rows(h, 'select id from accounts')).toHaveLength(1);
  });

  it('keeps a used invitation', async () => {
    const h = await open();
    await activeAlice(h);
    const [invitation] = await rows(h, 'select used_at, purge_after from invitations');
    expect(invitation.used_at).not.toBeNull();
    expect(invitation.purge_after).toBeNull();

    await retain(h, new Date(Date.now() + 365 * DAY_MS));
    expect(await rows(h, 'select id from invitations')).toHaveLength(1);
  });

  it('deletes an expired session and an expired verification, and keeps a session that has not expired', async () => {
    const h = await open();
    const { cookie } = await activeAlice(h);
    const [live] = await rows(h, 'select id, user_id, expires_at, purge_after from auth_sessions');
    expect(live.purge_after.getTime()).toBe(live.expires_at.getTime());
    const past = new Date(Date.now() - DAY_MS);
    const future = new Date(Date.now() + DAY_MS);
    await h.pg.query(
      `insert into auth_sessions (id, expires_at, token, updated_at, user_id) values ('ses_old', $1, 'old-token', $1, $2)`,
      [past, live.user_id],
    );
    await h.pg.query(
      `insert into auth_verifications (id, identifier, value, expires_at) values ('ver_old', 'a', 'x', $1), ('ver_new', 'b', 'y', $2)`,
      [past, future],
    );

    const result = await retain(h, new Date());
    expect(result.ran).toBe(true);
    expect(result.targets).toEqual([
      { module: 'identity', table: 'invitations', batches: 0, deleted: 0, end: 'done' },
      { module: 'identity', table: 'auth_sessions', batches: 1, deleted: 1, end: 'done' },
      { module: 'identity', table: 'auth_verifications', batches: 1, deleted: 1, end: 'done' },
      { module: 'identity', table: 'client_grants', batches: 0, deleted: 0, end: 'done' },
      { module: 'identity', table: 'service_credentials', batches: 0, deleted: 0, end: 'done' },
      { module: 'identity', table: 'adapter_registrations', batches: 0, deleted: 0, end: 'done' },
      { module: 'identity', table: 'link_challenges', batches: 0, deleted: 0, end: 'done' },
      { module: 'identity', table: 'link_states', batches: 0, deleted: 0, end: 'done' },
    ]);
    expect((await rows(h, 'select id from auth_sessions')).map((r) => r.id)).toEqual([live.id]);
    expect((await rows(h, 'select id from auth_verifications')).map((r) => r.id)).toEqual(['ver_new']);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
  });

  it('moves purge_after with expires_at when Better Auth extends a session', async () => {
    const clock = stepClock(new Date(Date.now() - 30 * DAY_MS));
    const h = await open({ clock });
    const { cookie } = await activeAlice(h);
    clock.advance(DAY_MS + 60_000);
    expect(await h.identity.authenticate.session(new Headers({ cookie }))).not.toBeNull();
    const [row] = await rows(h, 'select expires_at, purge_after from auth_sessions');
    expect(row.expires_at.getTime()).toBe(clock.now().getTime() + 7 * DAY_MS);
    expect(row.purge_after.getTime()).toBe(row.expires_at.getTime());
  });
});
