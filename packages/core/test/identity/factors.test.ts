import { getMigrations } from 'better-auth/db/migration';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AccountId } from '../../src/contracts/index.js';
import { betterAuthOptions } from '../../src/identity/engine/better-auth.js';
import { FRESH_SESSION_MS } from '../../src/identity/engine/factors.js';
import { resolveIdentitySettings } from '../../src/identity/settings.js';
import { createSignInLimit } from '../../src/identity/sign-in-limit.js';
import { AUTH_SECRET } from '../../src/identity/index.js';
import { SoftPasskey, totpCode } from './support/factors.js';
import { PUBLIC_URL, cookiesOf, newIdentityHarness, noConsent, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { CLIENT_ID, MCP, REDIRECT_URI, attachAccess, authorizePath, clientRequest, consent, locationOf, pkce, testTransport } from './support/oauth.js';

// SPECS.md, section Identity: passkeys and two-factor sign-in of milestone 5 (#484),
// acceptance tests 19, 20, 23, 24, 27 and 29. Decision 0005 states the trial.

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

  it('serves no email code, no TOTP URI and no passkey rename', async () => {
    const h = await open();
    const alice = await activeAlice(h);
    for (const path of ['/auth/two-factor/send-otp', '/auth/two-factor/verify-otp', '/auth/two-factor/get-totp-uri', '/auth/passkey/update-passkey']) {
      expect((await send(h.identity, 'POST', path, { cookie: alice.cookie, body: {} })).status, path).toBe(404);
    }
  });

  it('the generator of Better Auth finds no table or column to add after the migrations', async () => {
    const h = await open();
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
    const { toBeCreated, toBeAdded } = await getMigrations(
      betterAuthOptions({ deps, secret, signInLimit: createSignInLimit(deps), consent: noConsent }),
    );
    expect(toBeCreated).toEqual([]);
    expect(toBeAdded).toEqual([]);
  });
});
