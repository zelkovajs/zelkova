import { getMigrations } from 'better-auth/db/migration';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MIGRATE_ACTOR } from '../../src/contracts/index.js';
import type { AccountId, Caller } from '../../src/contracts/index.js';
import { betterAuthOptions } from '../../src/identity/engine/better-auth.js';
import { ENROLLMENT_MS, FRESH_SESSION_MS } from '../../src/identity/engine/factors.js';
import { resolveIdentitySettings } from '../../src/identity/settings.js';
import { SIGN_IN_LOCK_MS, createSignInLimit } from '../../src/identity/sign-in-limit.js';
import { AUTH_SECRET } from '../../src/identity/index.js';
import { SoftPasskey, totpCode } from './support/factors.js';
import { PUBLIC_URL, cookiesOf, newIdentityHarness, noConsent, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { CLIENT_ID, MCP, REDIRECT_URI, attachAccess, authorizePath, clientRequest, consent, locationOf, pkce, testTransport } from './support/oauth.js';

// SPECS.md, section Identity: passkeys and two-factor sign-in of milestone 5 (#484),
// acceptance tests 19, 20, 23, 24, 27 and 29, and the factor rule for administrators
// (#485) below. Decision 0005 states the trial.

const PASSWORD = 'correct horse battery';

let harness: IdentityHarness | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await harness?.close();
  harness = undefined;
});

async function open(options: Parameters<typeof newIdentityHarness>[0] = {}): Promise<IdentityHarness> {
  harness = await newIdentityHarness({ clientMetadataFetch: testTransport, ...options });
  return harness;
}

/**
 * Better Auth reads `Date.now()` for TOTP, not the Clock. Each TOTP test fixes the system
 * time, so a code from `totpCode` is the code of the server.
 */
function fixTime(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date());
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string): Promise<any[]> {
  return (await h.pg.query(query)).rows;
}

/** The meta of each admin entry of the account, oldest first. */
async function entries(h: IdentityHarness, accountId: string): Promise<Record<string, unknown>[]> {
  const found = await rows(h, `select meta from logs where kind = 'admin' and account_id = '${accountId}' order by id`);
  return found.map((r) => r.meta as Record<string, unknown>);
}

function join(...cookies: (string | undefined)[]): string {
  return cookies.filter((c) => c !== undefined && c !== '').join('; ');
}

/** Creates the owner Alice and accepts her invitation with a password. */
async function activeAlice(h: IdentityHarness): Promise<{ accountId: AccountId; cookie: string }> {
  const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
  expect(accepted.status).toBe(200);
  return { accountId: account.id, cookie: cookiesOf(accepted) };
}

/** Invites a person with the system role, and accepts the invitation with a password. */
async function activePerson(
  h: IdentityHarness,
  name: string,
  systemRole: 'member' | 'admin',
): Promise<{ accountId: AccountId; email: string; cookie: string }> {
  const alice = await activeAlice(h);
  await attachAccess(h);
  const email = `${name}@example.com`;
  const { account, inviteUrl } = await h.identity.admin.invite(
    { accountId: alice.accountId, accountKind: 'person', via: { kind: 'session' } },
    { email, displayName: name, systemRole },
  );
  const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
  expect(accepted.status).toBe(200);
  return { accountId: account.id, email, cookie: cookiesOf(accepted) };
}

function signIn(h: IdentityHarness, email: string, extra: Record<string, unknown> = {}): Promise<Response> {
  return send(h.identity, 'POST', '/auth/sign-in/email', { body: { email, password: PASSWORD, ...extra } });
}

/** Enrolls TOTP on My account. `verify-totp` replaces the session, so the result holds the new cookie. */
async function enrollTotp(h: IdentityHarness, cookie: string): Promise<{ totpURI: string; backupCodes: string[]; cookie: string }> {
  const enabled = await send(h.identity, 'POST', '/auth/two-factor/enable', { cookie, body: { password: PASSWORD } });
  expect(enabled.status).toBe(200);
  const { totpURI, backupCodes } = (await enabled.json()) as { totpURI: string; backupCodes: string[] };
  const verified = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie, body: { code: totpCode(totpURI) } });
  expect(verified.status, await verified.clone().text()).toBe(200);
  return { totpURI, backupCodes, cookie: cookiesOf(verified) };
}

function registerOptions(h: IdentityHarness, options: { cookie?: string; context?: string } = {}): Promise<Response> {
  const query = options.context === undefined ? '' : `?context=${encodeURIComponent(options.context)}`;
  return send(h.identity, 'GET', `/auth/passkey/generate-register-options${query}`, options.cookie === undefined ? {} : { cookie: options.cookie });
}

/** The registration of a passkey: the options, the ceremony of the authenticator, and the verification. */
async function registerPasskey(
  h: IdentityHarness,
  key: SoftPasskey,
  options: { cookie?: string; context?: string; origin?: string; requestOrigin?: string } = {},
): Promise<Response> {
  const generated = await registerOptions(h, options);
  expect(generated.status, await generated.clone().text()).toBe(200);
  const response = key.register((await generated.json()) as Parameters<SoftPasskey['register']>[0], options.origin ?? PUBLIC_URL);
  const headers = new Headers({ origin: options.requestOrigin ?? PUBLIC_URL, 'content-type': 'application/json' });
  headers.set('cookie', join(options.cookie, cookiesOf(generated)));
  return h.identity.httpHandler(
    new Request(`${PUBLIC_URL}/auth/passkey/verify-registration`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ response, createSession: options.context !== undefined }),
    }),
  );
}

/** A passkey sign-in: the options, the assertion of the authenticator, and the verification. */
async function passkeySignIn(h: IdentityHarness, key: SoftPasskey, extra: Record<string, unknown> = {}): Promise<Response> {
  const generated = await send(h.identity, 'GET', '/auth/passkey/generate-authenticate-options');
  expect(generated.status).toBe(200);
  const response = key.authenticate((await generated.json()) as Parameters<SoftPasskey['authenticate']>[0], PUBLIC_URL);
  return send(h.identity, 'POST', '/auth/passkey/verify-authentication', { cookie: cookiesOf(generated), body: { response, ...extra } });
}

async function sessionOf(h: IdentityHarness, cookie: string): Promise<string | null> {
  return (await h.identity.authenticate.session(new Headers({ cookie })))?.accountId ?? null;
}

describe('passkeys and two-factor: acceptance tests', () => {
  it('acceptance 19: an owner accepts her invitation with a passkey, has no password and a session, and then signs in with the passkey', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const token = tokenOf(inviteUrl);
    const key = new SoftPasskey();

    const registered = await registerPasskey(h, key, { context: `invite:${token}` });
    expect(registered.status, await registered.clone().text()).toBe(200);
    const body = (await registered.clone().json()) as { session: Record<string, unknown> };
    expect(body.session).not.toHaveProperty('token');
    expect(await sessionOf(h, cookiesOf(registered))).toBe(account.id);

    expect((await h.identity.accounts.get(account.id)).status).toBe('active');
    expect(await rows(h, 'select user_id, credential_id from auth_passkeys')).toEqual([{ user_id: account.id, credential_id: key.credentialId }]);
    expect(await rows(h, 'select id from auth_credentials')).toEqual([]);
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(404);
    // The used invitation registers no second passkey.
    expect((await registerOptions(h, { context: `invite:${token}` })).status).toBe(404);

    const signedIn = await passkeySignIn(h, key);
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    expect(((await signedIn.clone().json()) as { session: Record<string, unknown> }).session).not.toHaveProperty('token');
    expect(await sessionOf(h, cookiesOf(signedIn))).toBe(account.id);

    const actions = (await entries(h, account.id)).map((e) => [e['action'], e['factor']]);
    expect(actions).toEqual([
      ['invitation.accept', undefined],
      ['factor.add', 'passkey'],
    ]);
    const [{ public_key }] = await rows(h, 'select public_key from auth_passkeys');
    for (const entry of await entries(h, account.id)) expect(JSON.stringify(entry)).not.toContain(public_key);
  });

  it('acceptance 20: an administrator with TOTP signs in from an OAuth authorization, and the TOTP step with oauth_query goes on to /consent', async () => {
    fixTime();
    const h = await open();
    const bea = await activePerson(h, 'bea', 'admin');
    const { totpURI } = await enrollTotp(h, bea.cookie);
    vi.setSystemTime(Date.now() + 60_000);

    const { verifier, challenge } = pkce();
    const authorized = await clientRequest(
      h,
      'GET',
      authorizePath({
        response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'zelkova offline_access',
        state: 'state-1', code_challenge: challenge, code_challenge_method: 'S256', resource: MCP,
      }),
    );
    const oauthQuery = locationOf(authorized).search.slice(1);

    const sessions = (await rows(h, `select count(*)::int as n from auth_sessions where user_id = '${bea.accountId}'`))[0].n;
    const password = await signIn(h, bea.email, { oauth_query: oauthQuery });
    expect(password.status).toBe(200);
    expect(await password.clone().json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    expect(await sessionOf(h, cookiesOf(password))).toBeNull();
    expect((await rows(h, `select count(*)::int as n from auth_sessions where user_id = '${bea.accountId}'`))[0].n).toBe(sessions);

    const code = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', {
      cookie: cookiesOf(password),
      body: { code: totpCode(totpURI), oauth_query: oauthQuery },
    });
    expect(code.status, await code.clone().text()).toBe(200);
    const next = (await code.clone().json()) as { redirect: boolean; url: string };
    expect(next.redirect).toBe(true);
    const page = new URL(next.url, PUBLIC_URL);
    expect(page.pathname).toBe('/consent');
    const cookie = cookiesOf(code);
    expect(await sessionOf(h, cookie)).toBe(bea.accountId);

    // The MCP client then gets its token.
    const consented = await consent(h, cookie, page, []);
    expect(consented.status, await consented.clone().text()).toBe(200);
    const back = new URL(((await consented.json()) as { url: string }).url);
    const token = await clientRequest(h, 'POST', '/auth/oauth2/token', {
      grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID, code_verifier: verifier, resource: MCP,
    });
    expect(token.status).toBe(200);
  });

  it('acceptance 23: a member with TOTP signs in with a backup code, and the same code then fails with INVALID_BACKUP_CODE', async () => {
    fixTime();
    const h = await open();
    const bob = await activePerson(h, 'bob', 'member');
    const { backupCodes } = await enrollTotp(h, bob.cookie);
    expect(backupCodes).toHaveLength(10);
    const backupCode = backupCodes[0] ?? '';

    const first = await signIn(h, bob.email);
    const used = await send(h.identity, 'POST', '/auth/two-factor/verify-backup-code', { cookie: cookiesOf(first), body: { code: backupCode } });
    expect(used.status, await used.clone().text()).toBe(200);
    expect(await used.clone().json()).not.toHaveProperty('token');
    expect(await sessionOf(h, cookiesOf(used))).toBe(bob.accountId);

    const second = await signIn(h, bob.email);
    const again = await send(h.identity, 'POST', '/auth/two-factor/verify-backup-code', { cookie: cookiesOf(second), body: { code: backupCode } });
    expect(again.status).toBe(401);
    expect(await again.json()).toMatchObject({ code: 'INVALID_BACKUP_CODE' });
    expect(await sessionOf(h, cookiesOf(again))).toBeNull();
  });

  it('acceptance 24: a TOTP step with trustDevice: true answers 400 invalid_input and starts no session', async () => {
    fixTime();
    const h = await open();
    const bob = await activePerson(h, 'bob', 'member');
    const { totpURI } = await enrollTotp(h, bob.cookie);
    const sessions = await rows(h, `select id from auth_sessions where user_id = '${bob.accountId}'`);

    const password = await signIn(h, bob.email);
    const trusted = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', {
      cookie: cookiesOf(password),
      body: { code: totpCode(totpURI), trustDevice: true },
    });
    expect(trusted.status).toBe(400);
    expect(await trusted.json()).toMatchObject({ code: 'invalid_input' });
    expect(trusted.headers.getSetCookie()).toEqual([]);
    expect(await rows(h, `select id from auth_sessions where user_id = '${bob.accountId}'`)).toEqual(sessions);

    // The challenge stays, so the code without trustDevice still works.
    const plain = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie: cookiesOf(password), body: { code: totpCode(totpURI) } });
    expect(plain.status).toBe(200);
  });

  it('acceptance 27: the passkey plugin refuses a registration from an origin other than the origin of server.publicUrl', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    const other = 'https://other.zelkova.test';

    // A ceremony on the second origin, sent with the Origin header of publicUrl: the plugin refuses it.
    const refused = await registerPasskey(h, new SoftPasskey(), { cookie: alice.cookie, origin: other });
    expect(refused.status).toBe(400);
    // The same ceremony with the Origin header of the second origin.
    const fromOther = await registerPasskey(h, new SoftPasskey(), { cookie: alice.cookie, origin: other, requestOrigin: other });
    expect(fromOther.status).toBeGreaterThanOrEqual(400);
    expect(await rows(h, 'select id from auth_passkeys')).toEqual([]);

    // The origin of publicUrl works.
    const accepted = await registerPasskey(h, new SoftPasskey(), { cookie: alice.cookie });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await rows(h, 'select id from auth_passkeys')).toHaveLength(1);
  });

  it('acceptance 29: a session of 11 minutes gets 403 fresh_session_required for a passkey, and a new sign-in can add it', async () => {
    const clock: StepClock = stepClock();
    const h = await open({ clock });
    const alice = await activeAlice(h);
    clock.advance(11 * 60 * 1_000);

    const old = await registerOptions(h, { cookie: alice.cookie });
    expect(old.status).toBe(403);
    expect(await old.json()).toMatchObject({ code: 'fresh_session_required' });
    expect(await rows(h, 'select id from auth_passkeys')).toEqual([]);

    const signedIn = await signIn(h, 'alice@example.com');
    const registered = await registerPasskey(h, new SoftPasskey(), { cookie: cookiesOf(signedIn) });
    expect(registered.status, await registered.clone().text()).toBe(200);
    expect(await rows(h, 'select user_id from auth_passkeys')).toEqual([{ user_id: alice.accountId }]);
  });
});

describe('passkeys and two-factor', () => {
  it('a backup code and a passkey sign-in with oauth_query each go on to /consent', async () => {
    fixTime();
    const h = await open();
    const bea = await activePerson(h, 'bea', 'admin');
    const { backupCodes, cookie } = await enrollTotp(h, bea.cookie);
    const key = new SoftPasskey();
    expect((await registerPasskey(h, key, { cookie })).status).toBe(200);
    const oauthQuery = async (): Promise<string> => {
      const authorized = await clientRequest(
        h,
        'GET',
        authorizePath({
          response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'zelkova offline_access',
          state: 'state-1', code_challenge: pkce().challenge, code_challenge_method: 'S256', resource: MCP,
        }),
      );
      return locationOf(authorized).search.slice(1);
    };
    const expectConsent = async (response: Response): Promise<void> => {
      expect(response.status, await response.clone().text()).toBe(200);
      const next = (await response.clone().json()) as { redirect: boolean; url: string };
      expect(next.redirect).toBe(true);
      expect(new URL(next.url, PUBLIC_URL).pathname).toBe('/consent');
      expect(await sessionOf(h, cookiesOf(response))).toBe(bea.accountId);
    };

    const backupQuery = await oauthQuery();
    const password = await signIn(h, bea.email, { oauth_query: backupQuery });
    await expectConsent(
      await send(h.identity, 'POST', '/auth/two-factor/verify-backup-code', {
        cookie: cookiesOf(password),
        body: { code: backupCodes[0] ?? '', oauth_query: backupQuery },
      }),
    );
    await expectConsent(await passkeySignIn(h, key, { oauth_query: await oauthQuery() }));
  });

  it('a session of 9 minutes can add a passkey, and the limit is 10 minutes', async () => {
    const clock = stepClock();
    const h = await open({ clock });
    const alice = await activeAlice(h);
    clock.advance(FRESH_SESSION_MS - 60_000);
    expect((await registerOptions(h, { cookie: alice.cookie })).status).toBe(200);
    clock.advance(60_000);
    expect((await registerOptions(h, { cookie: alice.cookie })).status).toBe(403);
  });

  it('a registration without a session and without an open invitation is refused', async () => {
    const h = await open();
    expect((await registerOptions(h)).status).toBe(401);
    expect((await registerOptions(h, { context: 'invite:unknown' })).status).toBe(404);
    expect((await registerOptions(h, { context: 'enroll' })).status).toBe(401);
  });

  it('a session of a different account cannot use an invitation for a passkey', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    await attachAccess(h);
    const { account, inviteUrl } = await h.identity.admin.invite(
      { accountId: alice.accountId, accountKind: 'person', via: { kind: 'session' } },
      { email: 'bob@example.com', displayName: 'Bob' },
    );
    const refused = await registerPasskey(h, new SoftPasskey(), { cookie: alice.cookie, context: `invite:${tokenOf(inviteUrl)}` });
    expect(refused.status).toBe(404);
    expect(await rows(h, 'select id from auth_passkeys')).toEqual([]);
    expect((await h.identity.accounts.get(account.id)).status).toBe('invited');
  });

  it('a passkey write that fails after the acceptance reopens the invitation, and the person can accept it again (#528)', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const token = tokenOf(inviteUrl);
    // A trigger makes the insert of the passkey row fail, as a database error does.
    await h.pg.exec(`
      create function fail_passkey() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$;
      create trigger fail_passkey before insert on auth_passkeys for each row execute function fail_passkey();
    `);

    const failed = await registerPasskey(h, new SoftPasskey(), { context: `invite:${token}` });
    expect(failed.status).toBe(500);
    expect(cookiesOf(failed)).not.toContain('session_token');
    expect((await h.identity.accounts.get(account.id)).status).toBe('invited');
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(200);
    expect(await rows(h, 'select id from auth_passkeys')).toEqual([]);

    await h.pg.exec('drop trigger fail_passkey on auth_passkeys');
    const registered = await registerPasskey(h, new SoftPasskey(), { context: `invite:${token}` });
    expect(registered.status, await registered.clone().text()).toBe(200);
    expect((await h.identity.accounts.get(account.id)).status).toBe('active');
    expect((await entries(h, account.id)).map((e) => e['action'])).toEqual([
      'invitation.accept',
      'invitation.reopen',
      'invitation.accept',
      'factor.add',
    ]);
  });

  it('a session write that fails after the passkey write keeps the acceptance, and the person signs in with the passkey (#528)', async () => {
    const h = await open();
    const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
    const token = tokenOf(inviteUrl);
    await h.pg.exec(`
      create function fail_session() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$;
      create trigger fail_session before insert on auth_sessions for each row execute function fail_session();
    `);
    const key = new SoftPasskey();

    const failed = await registerPasskey(h, key, { context: `invite:${token}` });
    expect(failed.status).toBe(500);
    expect((await h.identity.accounts.get(account.id)).status).toBe('active');
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(404);
    expect(await rows(h, 'select credential_id from auth_passkeys')).toEqual([{ credential_id: key.credentialId }]);

    await h.pg.exec('drop trigger fail_session on auth_sessions');
    const signedIn = await passkeySignIn(h, key);
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    expect(await sessionOf(h, cookiesOf(signedIn))).toBe(account.id);
  });

  it('a reopen leaves an invitation used when a reissue made a newer one (#528)', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    await attachAccess(h);
    const caller: Caller = { accountId: alice.accountId, accountKind: 'person', via: { kind: 'session' } };
    const { account, inviteUrl } = await h.identity.admin.invite(caller, { email: 'bob@example.com', displayName: 'Bob' });
    const token = tokenOf(inviteUrl);
    // A newer invitation of the account stands for a reissue in the window between the
    // acceptance and the failed passkey write.
    await h.pg.exec(`
      insert into invitations (id, account_id, token_hash, expires_at, created_by, created_at)
        select 'inv_newer', account_id, 'newer', expires_at, null, created_at + interval '1 second'
        from invitations where account_id = '${account.id}';
      create function fail_passkey() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$;
      create trigger fail_passkey before insert on auth_passkeys for each row execute function fail_passkey();
    `);

    const failed = await registerPasskey(h, new SoftPasskey(), { context: `invite:${token}` });
    expect(failed.status).toBe(500);
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(404);
    expect((await entries(h, account.id)).map((e) => e['action'])).not.toContain('invitation.reopen');
  });

  it('a passkey write that fails after the acceptance of a reset reopens the invitation, and the account stays active (#528)', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    await attachAccess(h);
    const caller: Caller = { accountId: alice.accountId, accountKind: 'person', via: { kind: 'session' } };
    const { account, inviteUrl } = await h.identity.admin.invite(caller, { email: 'bob@example.com', displayName: 'Bob' });
    expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
    const reissued = await h.identity.admin.reissueInvite(caller, account.id);
    const token = tokenOf(reissued.inviteUrl);
    await h.pg.exec(`
      create function fail_passkey() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$;
      create trigger fail_passkey before insert on auth_passkeys for each row execute function fail_passkey();
    `);

    const failed = await registerPasskey(h, new SoftPasskey(), { context: `invite:${token}` });
    expect(failed.status).toBe(500);
    expect((await h.identity.accounts.get(account.id)).status).toBe('active');
    expect((await send(h.identity, 'GET', `/auth/invite/${token}`)).status).toBe(200);
    expect((await entries(h, account.id)).at(-1)).toMatchObject({ action: 'invitation.reopen', before: 'active', after: 'active' });
  });

  it('a person lists and removes a passkey on My account, and each change writes an admin entry', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    const key = new SoftPasskey();
    expect((await registerPasskey(h, key, { cookie: alice.cookie })).status).toBe(200);

    const listed = await send(h.identity, 'GET', '/auth/passkey/list-user-passkeys', { cookie: alice.cookie });
    expect(listed.status).toBe(200);
    const [passkey] = (await listed.json()) as { id: string; credentialID: string }[];
    expect(passkey?.credentialID).toBe(key.credentialId);

    const removed = await send(h.identity, 'POST', '/auth/passkey/delete-passkey', { cookie: alice.cookie, body: { id: passkey?.id } });
    expect(removed.status).toBe(200);
    expect(await rows(h, 'select id from auth_passkeys')).toEqual([]);
    expect((await passkeySignIn(h, key)).status).toBe(401);

    const actions = (await entries(h, alice.accountId)).map((e) => [e['action'], e['factor'], e['target']]);
    expect(actions.slice(-2)).toEqual([
      ['factor.add', 'passkey', alice.accountId],
      ['factor.remove', 'passkey', alice.accountId],
    ]);
  });

  it('TOTP on My account: enrollment, a sign-in with a code, a wrong code, new backup codes and the removal, each with its admin entry', async () => {
    fixTime();
    const h = await open();
    const alice = await activeAlice(h);
    const enabled = await send(h.identity, 'POST', '/auth/two-factor/enable', { cookie: alice.cookie, body: { password: PASSWORD } });
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    expect(totpURI).toMatch(/^otpauth:\/\/totp\/Zelkova:alice%40example\.com\?secret=/);
    // An unverified secret is no factor: the password alone still gives a session.
    const before = await signIn(h, 'alice@example.com');
    expect(await sessionOf(h, cookiesOf(before))).toBe(alice.accountId);

    const wrong = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie: alice.cookie, body: { code: '000000' === totpCode(totpURI) ? '111111' : '000000' } });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: 'INVALID_CODE' });
    const verified = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie: alice.cookie, body: { code: totpCode(totpURI) } });
    expect(verified.status).toBe(200);
    expect(await verified.clone().json()).not.toHaveProperty('token');
    const cookie = cookiesOf(verified);
    expect((await rows(h, 'select two_factor_enabled from auth_users'))[0].two_factor_enabled).toBe(true);
    const [stored] = await rows(h, 'select secret, backup_codes, verified from auth_two_factors');
    expect(stored.verified).toBe(true);
    expect(totpURI).not.toContain(stored.secret);

    // A password sign-in now asks for the code.
    const password = await signIn(h, 'alice@example.com');
    expect(await password.clone().json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    const badStep = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie: cookiesOf(password), body: { code: totpCode(totpURI, Date.now() - 5 * 60_000) } });
    expect(badStep.status).toBe(401);
    expect(await badStep.json()).toMatchObject({ code: 'INVALID_CODE' });
    const step = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie: cookiesOf(password), body: { code: totpCode(totpURI) } });
    expect(step.status).toBe(200);
    expect(await step.clone().json()).not.toHaveProperty('token');
    expect(await sessionOf(h, cookiesOf(step))).toBe(alice.accountId);

    const renewed = await send(h.identity, 'POST', '/auth/two-factor/generate-backup-codes', { cookie, body: { password: PASSWORD } });
    expect(renewed.status).toBe(200);
    const { backupCodes } = (await renewed.json()) as { backupCodes: string[] };
    expect(backupCodes).toHaveLength(10);

    const disabled = await send(h.identity, 'POST', '/auth/two-factor/disable', { cookie, body: { password: PASSWORD } });
    expect(disabled.status).toBe(200);
    expect(await rows(h, 'select id from auth_two_factors')).toEqual([]);
    const after = await signIn(h, 'alice@example.com');
    expect(await sessionOf(h, cookiesOf(after))).toBe(alice.accountId);

    const actions = (await entries(h, alice.accountId)).map((e) => [e['action'], e['factor']]);
    expect(actions.slice(1)).toEqual([
      ['factor.add', 'totp'],
      ['factor.renew-backup-codes', undefined],
      ['factor.remove', 'totp'],
    ]);
    const secret = new URL(totpURI).searchParams.get('secret') ?? '';
    await h.logger.flush();
    for (const line of [...h.lines, ...(await entries(h, alice.accountId)).map((e) => JSON.stringify(e))]) {
      expect(line).not.toContain(secret);
      for (const backupCode of backupCodes) expect(line).not.toContain(backupCode);
    }
  });

  it('10 wrong passwords at /two-factor/enable give 429 rate_limited for 15 minutes, also with the right password and at sign-in', async () => {
    const clock = stepClock();
    const h = await open({ clock });
    const alice = await activeAlice(h);
    for (let i = 0; i < 10; i++) {
      const wrong = await send(h.identity, 'POST', '/auth/two-factor/enable', { cookie: alice.cookie, body: { password: `wrong password ${i}` } });
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({ code: 'INVALID_PASSWORD' });
      clock.advance(60_000);
    }
    const refused = await send(h.identity, 'POST', '/auth/two-factor/enable', { cookie: alice.cookie, body: { password: PASSWORD } });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
    expect(await rows(h, 'select id from auth_two_factors')).toEqual([]);
    // The paths share the limit of failed sign-ins for the email.
    expect((await signIn(h, 'alice@example.com')).status).toBe(429);

    // The last failure was 1 minute before the refusal.
    clock.advance(SIGN_IN_LOCK_MS - 60_000);
    const enabled = await send(h.identity, 'POST', '/auth/two-factor/enable', { cookie: alice.cookie, body: { password: PASSWORD } });
    expect(enabled.status).toBe(200);
  });

  it('wrong passwords at /two-factor/disable and /two-factor/generate-backup-codes count in the limit, and the limit refuses each path', async () => {
    fixTime();
    const h = await open({ settings: { signIn: { maxFailures: 2 } } });
    const alice = await activeAlice(h);
    const { cookie } = await enrollTotp(h, alice.cookie);
    const call = (path: string, password: string): Promise<Response> => send(h.identity, 'POST', `/auth/two-factor/${path}`, { cookie, body: { password } });

    const wrongCodes = await call('generate-backup-codes', 'wrong password 1');
    expect(wrongCodes.status).toBe(400);
    expect(await wrongCodes.json()).toMatchObject({ code: 'INVALID_PASSWORD' });
    expect((await call('generate-backup-codes', PASSWORD)).status).toBe(200);
    expect((await call('disable', 'wrong password 2')).status).toBe(400);

    for (const path of ['disable', 'generate-backup-codes', 'enable']) {
      const refused = await call(path, PASSWORD);
      expect(refused.status, path).toBe(429);
      expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
    }
    expect((await rows(h, 'select two_factor_enabled from auth_users'))[0].two_factor_enabled).toBe(true);
    expect((await signIn(h, 'alice@example.com')).status).toBe(429);
  });

  it('checks no more than identity.signIn.maxFailures passwords of parallel requests at /two-factor/enable (#539)', async () => {
    const h = await open({ settings: { signIn: { maxFailures: 3 } } });
    const alice = await activeAlice(h);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        send(h.identity, 'POST', '/auth/two-factor/enable', { cookie: alice.cookie, body: { password: `wrong password ${i}` } }),
      ),
    );
    const codes = await Promise.all(results.map(async (r) => `${r.status} ${((await r.json()) as { code: string }).code}`));
    // A `400 INVALID_PASSWORD` is a checked password. The limit refuses each other request before the check.
    expect(codes.sort()).toEqual([...Array<string>(3).fill('400 INVALID_PASSWORD'), ...Array<string>(9).fill('429 rate_limited')]);
    expect(await rows(h, 'select id from auth_two_factors')).toEqual([]);
  });

  it('failed sign-ins for the email of the session refuse /two-factor/enable', async () => {
    const h = await open({ settings: { signIn: { maxFailures: 2 } } });
    const alice = await activeAlice(h);
    for (const password of ['wrong password 1', 'wrong password 2']) {
      expect((await send(h.identity, 'POST', '/auth/sign-in/email', { body: { email: 'alice@example.com', password } })).status).toBe(401);
    }
    const refused = await send(h.identity, 'POST', '/auth/two-factor/enable', { cookie: alice.cookie, body: { password: PASSWORD } });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
  });

  it('serves no email code, no TOTP URI and no passkey rename', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    for (const path of ['/auth/two-factor/send-otp', '/auth/two-factor/verify-otp', '/auth/two-factor/get-totp-uri', '/auth/passkey/update-passkey']) {
      expect((await send(h.identity, 'POST', path, { cookie: alice.cookie, body: {} })).status, path).toBe(404);
    }
  });

  it('the generator of Better Auth finds no table or column to add after the migrations', async () => {
    const h = await open();
    const secret = await h.store.internalKeys.use(AUTH_SECRET);
    const deps = {
      store: h.store,
      logger: h.logger,
      clock: stepClock(),
      ids: () => {
        throw new Error('unused');
      },
      settings: resolveIdentitySettings({ publicUrl: PUBLIC_URL }),
    };
    const { toBeCreated, toBeAdded } = await getMigrations(
      betterAuthOptions({ deps, secret, signInLimit: createSignInLimit(deps), consent: noConsent }),
    );
    expect(toBeCreated).toEqual([]);
    expect(toBeAdded).toEqual([]);
  });
});

// SPECS.md, section Identity: the factor rule for administrators of milestone 5 (#485),
// acceptance tests 4, 21, 22, 25, 26 and 28. Each test turns `identity.requireMfaForAdmins` on.

const ENROLL_COOKIE = '__Secure-better-auth.enroll';

/** The harness with `identity.requireMfaForAdmins` on, and the owner Alice as a session caller. */
async function openWithRule(options: Parameters<typeof newIdentityHarness>[0] = {}): Promise<{ h: IdentityHarness; alice: Caller }> {
  const h = await open({ ...options, settings: { requireMfaForAdmins: true, ...options.settings } });
  const { account, inviteUrl } = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
  expect(await accepted.json()).toEqual({ enroll: true });
  await attachAccess(h);
  return { h, alice: { accountId: account.id, accountKind: 'person', via: { kind: 'session' } } };
}

/** Invites a member, accepts the invitation with a password, and returns the session cookie. */
async function activeMember(h: IdentityHarness, alice: Caller, name: string): Promise<{ accountId: AccountId; email: string; cookie: string }> {
  const email = `${name}@example.com`;
  const { account, inviteUrl } = await h.identity.admin.invite(alice, { email, displayName: name });
  const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ accountId: account.id });
  return { accountId: account.id, email, cookie: cookiesOf(accepted) };
}

/** The value of the enrollment cookie of a response, or undefined. */
function enrollCookie(response: Response): string | undefined {
  return response.headers.getSetCookie().find((c) => c.startsWith(`${ENROLL_COOKIE}=`) && !c.includes('Max-Age=0'))?.split(';')[0];
}

async function sessionCount(h: IdentityHarness, accountId: string): Promise<number> {
  return (await rows(h, `select count(*)::int as n from auth_sessions where user_id = '${accountId}'`))[0].n;
}

/** An authorization request of the MCP client, and the signed query of `/sign-in`. */
async function signedQuery(h: IdentityHarness): Promise<string> {
  const authorized = await clientRequest(
    h,
    'GET',
    authorizePath({
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'zelkova offline_access',
      state: 'state-1', code_challenge: pkce().challenge, code_challenge_method: 'S256', resource: MCP,
    }),
  );
  return locationOf(authorized).search.slice(1);
}

describe('the factor rule for administrators: acceptance tests', () => {
  it('acceptance 4: a promoted member signs in with a password, gets 403 enrollment_required with the enrollment cookie, and no session', async () => {
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    expect(await sessionOf(h, dana.cookie)).toBe(dana.accountId);

    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    // The promotion ended the sessions.
    expect(await sessionOf(h, dana.cookie)).toBeNull();

    const refused = await signIn(h, dana.email);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'enrollment_required' });
    expect(enrollCookie(refused)).toBeDefined();
    expect(await sessionOf(h, cookiesOf(refused))).toBeNull();
    expect(await sessionCount(h, dana.accountId)).toBe(0);

    // With oauth_query, the authorization does not continue.
    const oauth = await signIn(h, dana.email, { oauth_query: await signedQuery(h) });
    expect(oauth.status).toBe(403);
    expect(await oauth.json()).toMatchObject({ code: 'enrollment_required' });
    expect(oauth.headers.get('location')).toBeNull();
    expect(await sessionCount(h, dana.accountId)).toBe(0);
  });

  it('acceptance 21: an administrator with a passkey and no TOTP gets 403 passkey_required after a password, with no session and no enrollment cookie', async () => {
    const { h, alice } = await openWithRule();
    const erin = await activeMember(h, alice, 'erin');
    const key = new SoftPasskey();
    expect((await registerPasskey(h, key, { cookie: erin.cookie })).status).toBe(200);
    await h.identity.admin.setSystemRole(alice, erin.accountId, 'admin');

    const refused = await signIn(h, erin.email);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'passkey_required' });
    expect(enrollCookie(refused)).toBeUndefined();
    expect(await sessionCount(h, erin.accountId)).toBe(0);

    const signedIn = await passkeySignIn(h, key);
    expect(signedIn.status).toBe(200);
    expect(await sessionOf(h, cookiesOf(signedIn))).toBe(erin.accountId);
  });

  it('acceptance 22: an administrator enrolls TOTP at /enroll with the enrollment cookie, and the same cookie then answers 401 enrollment_expired', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const cookie = enrollCookie(await signIn(h, dana.email)) ?? '';

    const enabled = await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password: PASSWORD } });
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const { totpURI, backupCodes } = (await enabled.json()) as { totpURI: string; backupCodes: string[] };
    expect(totpURI).toMatch(/^otpauth:\/\/totp\/Zelkova:dana%40example\.com\?secret=/);
    expect(backupCodes).toHaveLength(10);
    // The secret is not yet a factor, and the process session of the call is gone.
    expect(await sessionCount(h, dana.accountId)).toBe(0);

    const wrongCode = totpCode(totpURI) === '000000' ? '111111' : '000000';
    const wrong = await send(h.identity, 'POST', '/auth/enroll/totp/verify', { cookie, body: { code: wrongCode } });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: 'INVALID_CODE' });
    expect(await sessionCount(h, dana.accountId)).toBe(0);

    const verified = await send(h.identity, 'POST', '/auth/enroll/totp/verify', { cookie, body: { code: totpCode(totpURI) } });
    expect(verified.status, await verified.clone().text()).toBe(200);
    expect(await verified.clone().json()).toEqual({ accountId: dana.accountId });
    expect(await sessionOf(h, cookiesOf(verified))).toBe(dana.accountId);
    expect(await sessionCount(h, dana.accountId)).toBe(1);
    expect(verified.headers.getSetCookie().some((c) => c.startsWith(`${ENROLL_COOKIE}=`) && c.includes('Max-Age=0'))).toBe(true);

    for (const path of ['/auth/enroll/totp', '/auth/enroll/totp/verify']) {
      const again = await send(h.identity, 'POST', path, { cookie, body: { password: PASSWORD, code: totpCode(totpURI) } });
      expect(again.status, path).toBe(401);
      expect(await again.json()).toMatchObject({ code: 'enrollment_expired' });
    }
    expect(await sessionCount(h, dana.accountId)).toBe(1);

    // The next password sign-in asks for the code.
    expect(await (await signIn(h, dana.email)).json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    const actions = (await entries(h, dana.accountId)).map((e) => [e['action'], e['factor']]);
    expect(actions.at(-1)).toEqual(['factor.add', 'totp']);
  });

  it('acceptance 25: an owner reissues the invitation of an administrator, and the acceptance deletes her factors and sends her to enrollment', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const erin = await activeMember(h, alice, 'erin');
    const { cookie } = await enrollTotp(h, erin.cookie);
    expect((await registerPasskey(h, new SoftPasskey(), { cookie })).status).toBe(200);
    await h.identity.admin.setSystemRole(alice, erin.accountId, 'admin');

    const { inviteUrl } = await h.identity.admin.reissueInvite(alice, erin.accountId);
    // Until the acceptance, the old factors stay, and the password alone gives no session.
    const before = await signIn(h, erin.email);
    expect(await before.json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    expect(await rows(h, `select id from auth_passkeys where user_id = '${erin.accountId}'`)).toHaveLength(1);

    const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ enroll: true });
    expect(enrollCookie(accepted)).toBeDefined();
    expect(await rows(h, `select id from auth_passkeys where user_id = '${erin.accountId}'`)).toEqual([]);
    expect(await rows(h, `select id from auth_two_factors where user_id = '${erin.accountId}'`)).toEqual([]);
    expect((await rows(h, `select two_factor_enabled from auth_users where id = '${erin.accountId}'`))[0].two_factor_enabled).toBe(false);
    expect(await sessionCount(h, erin.accountId)).toBe(0);

    const accept = (await entries(h, erin.accountId)).filter((e) => e['action'] === 'invitation.accept').at(-1);
    expect(accept).toMatchObject({ before: 'active', after: 'active', passkeysDeleted: 1, totpDeleted: true });

    const next = await signIn(h, erin.email);
    expect(next.status).toBe(403);
    expect(await next.json()).toMatchObject({ code: 'enrollment_required' });
  });

  it('acceptance 26: an administrator with one passkey and no TOTP cannot remove it, and one with TOTP and no passkey cannot turn TOTP off', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const erin = await activeMember(h, alice, 'erin');
    const key = new SoftPasskey();
    expect((await registerPasskey(h, key, { cookie: erin.cookie })).status).toBe(200);
    await h.identity.admin.setSystemRole(alice, erin.accountId, 'admin');
    const session = cookiesOf(await passkeySignIn(h, key));
    const [{ id }] = await rows(h, `select id from auth_passkeys where user_id = '${erin.accountId}'`);

    const refused = await send(h.identity, 'POST', '/auth/passkey/delete-passkey', { cookie: session, body: { id } });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'conflict' });
    expect(await rows(h, `select id from auth_passkeys where user_id = '${erin.accountId}'`)).toEqual([{ id }]);

    // With TOTP as a second factor, the passkey can go. TOTP is then the last factor.
    const { cookie } = await enrollTotp(h, session);
    const removed = await send(h.identity, 'POST', '/auth/passkey/delete-passkey', { cookie, body: { id } });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const disabled = await send(h.identity, 'POST', '/auth/two-factor/disable', { cookie, body: { password: PASSWORD } });
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toMatchObject({ code: 'conflict' });
    expect((await rows(h, `select two_factor_enabled from auth_users where id = '${erin.accountId}'`))[0].two_factor_enabled).toBe(true);
  });

  it('an administrator with a passkey and TOTP turns TOTP off, gets a new session and one factor.remove entry', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const erin = await activeMember(h, alice, 'erin');
    const key = new SoftPasskey();
    expect((await registerPasskey(h, key, { cookie: erin.cookie })).status).toBe(200);
    await h.identity.admin.setSystemRole(alice, erin.accountId, 'admin');
    const { cookie } = await enrollTotp(h, cookiesOf(await passkeySignIn(h, key)));
    const removesBefore = (await entries(h, erin.accountId)).filter((e) => e['action'] === 'factor.remove').length;

    const disabled = await send(h.identity, 'POST', '/auth/two-factor/disable', { cookie, body: { password: PASSWORD } });
    expect(disabled.status, await disabled.clone().text()).toBe(200);
    expect(cookiesOf(disabled)).not.toBe('');
    expect((await rows(h, `select two_factor_enabled from auth_users where id = '${erin.accountId}'`))[0].two_factor_enabled).toBe(false);
    expect((await entries(h, erin.accountId)).filter((e) => e['action'] === 'factor.remove')).toHaveLength(removesBefore + 1);
  });

  it('acceptance 28: resetFactors issues an invitation for a sole owner with one entry, and the acceptance deletes her factors', async () => {
    const { h, alice } = await openWithRule();
    const key = new SoftPasskey();
    const enroll = enrollCookie(await signIn(h, 'alice@example.com')) ?? '';
    expect((await registerPasskey(h, key, { cookie: enroll, context: 'enroll' })).status).toBe(200);

    const unknown = await h.identity.resetFactors('nobody@example.com').catch((error: unknown) => error);
    expect(unknown).toMatchObject({ code: 'not_found' });
    const invitations = await rows(h, 'select id, expires_at from invitations order by id');

    const { account, inviteUrl } = await h.identity.resetFactors(' Alice@Example.com ');
    expect(account.id).toBe(alice.accountId);
    expect(inviteUrl.startsWith(`${PUBLIC_URL}/invite/`)).toBe(true);
    // One new invitation, valid for 24 hours. The unknown email changed nothing.
    const after = await rows(h, 'select id, expires_at, created_by from invitations order by id');
    expect(after).toHaveLength(invitations.length + 1);
    const created = after.at(-1);
    expect(created.created_by).toBeNull();
    const ttl = new Date(created.expires_at).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(23 * 60 * 60 * 1_000);
    expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1_000);
    const resets = await rows(h, `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'account.reset-factors'`);
    expect(resets).toEqual([{ account_id: MIGRATE_ACTOR, meta: { action: 'account.reset-factors', target: alice.accountId, invitation: created.id } }]);

    const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
    expect(await accepted.json()).toEqual({ enroll: true });
    expect(await rows(h, 'select id from auth_passkeys')).toEqual([]);
    expect((await passkeySignIn(h, key)).status).toBe(401);
    expect(await (await signIn(h, 'alice@example.com')).json()).toMatchObject({ code: 'enrollment_required' });
  });
});


describe('the factor rule for administrators', () => {
  it('an owner with no factor issues a service credential: the process session passes the rule', async () => {
    const { h, alice } = await openWithRule();
    const service = await h.identity.admin.createServiceAccount(alice, { serviceName: 'nightly', displayName: 'Nightly' });
    const credential = await h.identity.admin.issueServiceCredential(alice, service.id);
    expect(credential.id.startsWith('svc_')).toBe(true);
  });

  it('an invited administrator who sets a password gets the enrollment cookie and no session, and enrolls a passkey at /enroll', async () => {
    const { h, alice } = await openWithRule();
    const { account, inviteUrl } = await h.identity.admin.invite(alice, { email: 'pia@example.com', displayName: 'Pia', systemRole: 'admin' });
    const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ enroll: true });
    expect(await sessionOf(h, cookiesOf(accepted))).toBeNull();
    expect(await sessionCount(h, account.id)).toBe(0);
    expect((await h.identity.accounts.get(account.id)).status).toBe('active');
    const cookie = enrollCookie(accepted) ?? '';

    const key = new SoftPasskey();
    const registered = await registerPasskey(h, key, { cookie, context: 'enroll' });
    expect(registered.status, await registered.clone().text()).toBe(200);
    expect(await sessionOf(h, cookiesOf(registered))).toBe(account.id);
    expect(registered.headers.getSetCookie().some((c) => c.startsWith(`${ENROLL_COOKIE}=`) && c.includes('Max-Age=0'))).toBe(true);
    expect(await rows(h, `select id from auth_passkeys where user_id = '${account.id}'`)).toHaveLength(1);
    expect((await entries(h, account.id)).map((e) => e['action'])).toContain('factor.add');

    // The old cookie stops at the first factor.
    expect((await registerOptions(h, { cookie, context: 'enroll' })).status).toBe(401);
    const again = await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password: PASSWORD } });
    expect(again.status).toBe(401);
    expect(await again.json()).toMatchObject({ code: 'enrollment_expired' });
  });

  it('the enrollment endpoints refuse a request without the cookie, and a cookie after 10 minutes', async () => {
    const clock = stepClock();
    const { h, alice } = await openWithRule({ clock });
    const dana = await activeMember(h, alice, 'dana');
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const none = await send(h.identity, 'POST', '/auth/enroll/totp', { body: { password: PASSWORD } });
    expect(none.status).toBe(401);
    expect(await none.json()).toMatchObject({ code: 'enrollment_expired' });

    const cookie = enrollCookie(await signIn(h, dana.email)) ?? '';
    clock.advance(ENROLLMENT_MS);
    const late = await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password: PASSWORD } });
    expect(late.status).toBe(401);
    expect(await late.json()).toMatchObject({ code: 'enrollment_expired' });
    expect(await rows(h, `select id from auth_two_factors where user_id = '${dana.accountId}'`)).toEqual([]);
  });

  it('a wrong password at /enroll/totp answers 400 and adds no TOTP row', async () => {
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const cookie = enrollCookie(await signIn(h, dana.email)) ?? '';
    const wrong = await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password: 'not the password' } });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: 'INVALID_PASSWORD' });
    expect(await rows(h, `select id from auth_two_factors where user_id = '${dana.accountId}'`)).toEqual([]);
    expect(await sessionCount(h, dana.accountId)).toBe(0);
  });

  it('wrong passwords at /enroll/totp count in the limit, and the limit refuses /enroll/totp with 429 rate_limited', async () => {
    const { h, alice } = await openWithRule({ settings: { signIn: { maxFailures: 2 } } });
    const dana = await activeMember(h, alice, 'dana');
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const cookie = enrollCookie(await signIn(h, dana.email)) ?? '';
    for (const password of ['wrong password 1', 'wrong password 2']) {
      expect((await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password } })).status).toBe(400);
    }
    const refused = await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password: PASSWORD } });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
    expect(await rows(h, `select id from auth_two_factors where user_id = '${dana.accountId}'`)).toEqual([]);
    expect(await sessionCount(h, dana.accountId)).toBe(0);
  });

  it('/enroll/totp/verify with oauth_query goes on to /consent', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const oauthQuery = await signedQuery(h);
    const refused = await signIn(h, dana.email, { oauth_query: oauthQuery });
    const cookie = enrollCookie(refused) ?? '';
    const enabled = await send(h.identity, 'POST', '/auth/enroll/totp', { cookie, body: { password: PASSWORD } });
    const { totpURI } = (await enabled.json()) as { totpURI: string };

    const verified = await send(h.identity, 'POST', '/auth/enroll/totp/verify', { cookie, body: { code: totpCode(totpURI), oauth_query: oauthQuery } });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const next = (await verified.clone().json()) as { redirect: boolean; url: string };
    expect(next.redirect).toBe(true);
    expect(new URL(next.url, PUBLIC_URL).pathname).toBe('/consent');
    expect(await sessionOf(h, cookiesOf(verified))).toBe(dana.accountId);
    expect(await sessionCount(h, dana.accountId)).toBe(1);
  });

  it('a passkey at /enroll with oauth_query goes on to /consent', async () => {
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const oauthQuery = await signedQuery(h);
    const cookie = enrollCookie(await signIn(h, dana.email, { oauth_query: oauthQuery })) ?? '';
    const generated = await registerOptions(h, { cookie, context: 'enroll' });
    expect(generated.status).toBe(200);
    const response = new SoftPasskey().register((await generated.json()) as Parameters<SoftPasskey['register']>[0], PUBLIC_URL);
    const verified = await send(h.identity, 'POST', '/auth/passkey/verify-registration', {
      cookie: join(cookie, cookiesOf(generated)),
      body: { response, createSession: true, oauth_query: oauthQuery },
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const next = (await verified.clone().json()) as { redirect: boolean; url: string };
    expect(next.redirect).toBe(true);
    expect(new URL(next.url, PUBLIC_URL).pathname).toBe('/consent');
    expect(await sessionOf(h, cookiesOf(verified))).toBe(dana.accountId);
  });

  it('a promoted member with TOTP signs in with the password and the code', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    const { totpURI } = await enrollTotp(h, dana.cookie);
    await h.identity.admin.setSystemRole(alice, dana.accountId, 'admin');
    const password = await signIn(h, dana.email);
    expect(await password.clone().json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    expect(enrollCookie(password)).toBeUndefined();
    const step = await send(h.identity, 'POST', '/auth/two-factor/verify-totp', { cookie: cookiesOf(password), body: { code: totpCode(totpURI) } });
    expect(step.status).toBe(200);
    expect(await sessionOf(h, cookiesOf(step))).toBe(dana.accountId);
  });

  it('the acceptance of a reissued invitation of a member also deletes her factors, and she gets a session', async () => {
    fixTime();
    const { h, alice } = await openWithRule();
    const dana = await activeMember(h, alice, 'dana');
    await enrollTotp(h, dana.cookie);
    const { inviteUrl } = await h.identity.admin.reissueInvite(alice, dana.accountId);
    const accepted = await send(h.identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: PASSWORD } });
    expect(await accepted.json()).toEqual({ accountId: dana.accountId });
    expect(await sessionOf(h, cookiesOf(accepted))).toBe(dana.accountId);
    expect(await rows(h, `select id from auth_two_factors where user_id = '${dana.accountId}'`)).toEqual([]);
    const accept = (await entries(h, dana.accountId)).filter((e) => e['action'] === 'invitation.accept').at(-1);
    expect(accept).toMatchObject({ passkeysDeleted: 0, totpDeleted: true });
  });

  it('with identity.requireMfaForAdmins off, an administrator gets a session with a password only', async () => {
    const h = await open();
    const bea = await activePerson(h, 'bea', 'admin');
    expect(await sessionOf(h, bea.cookie)).toBe(bea.accountId);
    const signedIn = await signIn(h, bea.email);
    expect(await sessionOf(h, cookiesOf(signedIn))).toBe(bea.accountId);
    expect(enrollCookie(signedIn)).toBeUndefined();
  });
});
