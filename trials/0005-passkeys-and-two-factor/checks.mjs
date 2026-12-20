// Trial 0005: the automated checks of issue #476.
//
// 1. The passkey plugin: package, version, licence, tables and the committed migration.
// 2. Passkey registration and sign-in on http://localhost and on an HTTPS publicUrl.
// 3. A passkey as the first credential of an invitation.
// 4. TOTP enrollment, TOTP sign-in after the password, backup codes, secret storage.
// 5. No session for an administrator without a second factor, and the enrollment.
// 6. The TOTP step and passkey sign-in with the signed oauth_query.
// 7. The test tools: a CDP virtual authenticator, and TOTP with a controlled clock.
// 8. The Content-Security-Policy of the console.
//
// Run: node checks.mjs
// The script prints one PASS, FAIL or INFO line for each result, and a RESULT line.
/* global document, window -- the functions of page.evaluate run in the browser. */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getMigrations } from 'better-auth/db/migration';
import { symmetricDecrypt } from 'better-auth/crypto';
import { chromium } from 'playwright';

import { CSP, MIGRATION_FILE, openDatabase, startServer, trialOptions } from './lib.mjs';

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function info(name, detail) {
  console.log(`INFO ${name} ${JSON.stringify(detail)}`);
}

const PASSWORD = 'correct horse battery staple';
const PORT_A = 18_451;
const PORT_B = 18_452;
const PORT_C = 18_453;
const A = `http://localhost:${PORT_A}`;

// ------------------------------------------------------------- the HTTP client

/** A client with a cookie jar. Each request carries the Origin of `origin`. */
function client(base, origin = base) {
  const cookies = new Map();
  const request = async (method, path, body, headers = {}) => {
    const response = await fetch(new URL(path, base), {
      method,
      redirect: 'manual',
      headers: {
        origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookies.size > 0 ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = response.headers.getSetCookie();
    for (const line of set) {
      const [pair, ...attributes] = line.split(';');
      const at = pair.indexOf('=');
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (value === '' || attributes.some((a) => /max-age=0/i.test(a.trim()))) cookies.delete(name);
      else cookies.set(name, value);
    }
    let data;
    const text = await response.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: response.status, data, setCookies: set.map((line) => line.split('=')[0]), location: response.headers.get('location') };
  };
  return { cookies, request, hasSession: () => [...cookies.keys()].some((name) => name.endsWith('session_token')) };
}

// ----------------------------------------------------------- TOTP and the clock

/** RFC 6238 with SHA-1, as Better Auth: the key is the UTF-8 bytes of the secret. */
function totp(secret, ms, period = 30) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(ms / 1000 / period)));
  const mac = createHmac('sha1', Buffer.from(secret, 'utf8')).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The secret of an otpauth URI. The URI holds base32 of the secret. */
function secretOf(uri) {
  const base32 = new URL(uri).searchParams.get('secret');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of base32.replace(/=+$/, '')) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes).toString('utf8');
}

// Item 7: Better Auth reads `Date.now()` for TOTP. The trial stops the clock at a set time.
const realNow = Date.now;
function setClock(ms) {
  Date.now = () => ms;
}
function realClock() {
  Date.now = realNow;
}

// ------------------------------------------------ check 1: package and migration

{
  const pkg = (name) => JSON.parse(readFileSync(join('node_modules', name, 'package.json'), 'utf8'));
  const passkeyPkg = pkg('@better-auth/passkey');
  check('check 1: the passkey plugin is the package @better-auth/passkey, MIT', passkeyPkg.license === 'MIT',
    { name: passkeyPkg.name, version: passkeyPkg.version, license: passkeyPkg.license, dependencies: passkeyPkg.dependencies });
  info('check 1: the WebAuthn libraries', Object.fromEntries(['@simplewebauthn/browser'].map((n) => [n, `${pkg(n).version} ${pkg(n).license}`])));
  const twoFactorDir = join('node_modules', 'better-auth', 'dist', 'plugins', 'two-factor');
  check('check 1: twoFactor is in better-auth itself (better-auth/plugins)', readFileSync(join(twoFactorDir, 'index.mjs'), 'utf8').includes('id: "two-factor"'));

  const { pg, db } = await openDatabase();
  const base = { publicUrl: A, db, secret: randomBytes(32).toString('hex') };
  await (await getMigrations(trialOptions({ ...base, withNewPlugins: false }))).runMigrations();
  const generated = (await (await getMigrations(trialOptions(base))).compileMigrations()).trim();
  const committed = readFileSync(MIGRATION_FILE, 'utf8').trim();
  check('check 1: the generator of Better Auth gives the committed migration.sql for the auth_ names', generated === committed);
  await pg.exec(committed);
  const after = await getMigrations(trialOptions(base));
  check('check 1: after migration.sql, the generator finds no table or column to add',
    after.toBeCreated.length === 0 && after.toBeAdded.length === 0, { toBeCreated: after.toBeCreated.length, toBeAdded: after.toBeAdded.length });
  const tables = (await pg.query("select table_name from information_schema.tables where table_name in ('auth_passkeys','auth_two_factors') order by 1")).rows.map((r) => r.table_name);
  check('check 1: the tables are auth_passkeys and auth_two_factors, and auth_users has two_factor_enabled',
    tables.join() === 'auth_passkeys,auth_two_factors' &&
      (await pg.query("select 1 from information_schema.columns where table_name = 'auth_users' and column_name = 'two_factor_enabled'")).rows.length === 1, tables);
  await db.destroy();
  await pg.close();
}

// ------------------------------------------------------------------ the server

const events = [];
const server = await startServer({ publicUrl: A, ports: [PORT_A, PORT_B], trustedOrigins: [`http://localhost:${PORT_B}`], log: (event, data) => events.push({ event, ...data }) });
const sessionsOf = async (userId) => Number((await server.pg.query('select count(*)::int as n from auth_sessions where user_id = $1', [userId])).rows[0].n);

const browser = await chromium.launch();

/** A browser context with a CDP virtual authenticator: CTAP2, internal, resident keys, user verification. */
async function newBrowser(origin) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const credentials = async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials;
  page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
  return { context, page, credentials, origin };
}

/** Waits for a status text, and returns it. */
async function statusAfter(page, pattern) {
  await page.waitForFunction((source) => new RegExp(source).test(document.getElementById('status').textContent), pattern.source, { timeout: 10_000 }).catch(() => {});
  return page.locator('#status').textContent();
}

try {
  // ---------------------------------------- check 3 and check 2: passkeys on localhost

  const alice = server.invite('alice@example.com', 'Alice', 'owner');
  const a = await newBrowser(A);
  const headers = (await a.page.goto(`${A}/invite/${alice.token}`)).headers();
  check('check 8: the trial sends the CSP of the console unchanged', headers['content-security-policy'] === CSP, headers['content-security-policy']);
  await statusAfter(a.page, /Choose/);
  await a.page.click('#invite-passkey');
  const aliceStatus = await statusAfter(a.page, /Signed in|failed/);
  check('check 3: an owner accepts an invitation with a passkey as the first credential, and gets a session',
    aliceStatus.includes('Signed in as alice@example.com'), aliceStatus);
  const aliceRows = {
    users: (await server.pg.query('select id from auth_users where id = $1', [alice.userId])).rows.length,
    passkeys: (await server.pg.query('select device_type, backed_up, transports, aaguid from auth_passkeys where user_id = $1', [alice.userId])).rows,
    credentials: (await server.pg.query('select provider_id from auth_credentials where user_id = $1', [alice.userId])).rows.length,
    invitationUsed: server.state.invitations.get(alice.token).usedAt !== null,
  };
  check('check 3: the user row has the account ID, one auth_passkeys row, no password, and the invitation is used',
    aliceRows.users === 1 && aliceRows.passkeys.length === 1 && aliceRows.credentials === 0 && aliceRows.invitationUsed, aliceRows);
  const credential = (await a.credentials())[0];
  check('check 2: on http://localhost the RP ID is localhost, and the passkey is a discoverable credential',
    credential?.rpId === 'localhost' && credential?.isResidentCredential === true, { rpId: credential?.rpId, resident: credential?.isResidentCredential });
  const again = await (await fetch(`${A}/auth/invite/${alice.token}`)).status;
  check('check 3: the invitation URL then answers 404', again === 404, again);

  await a.page.click('#sign-out');
  await statusAfter(a.page, /Sign in/);
  await a.page.click('#passkey-sign-in');
  const passkeySignIn = await statusAfter(a.page, /Signed in|failed/);
  check('check 2: the owner signs in with the passkey on http://localhost, with no password and no TOTP', passkeySignIn.includes('Signed in as alice'), passkeySignIn);
  check('check 8: the passkey pages caused no CSP violation', (await a.page.evaluate(() => window.cspViolations)).length === 0,
    await a.page.evaluate(() => window.cspViolations));

  // An origin other than the origin of publicUrl, with the same RP ID. The origin is in
  // trustedOrigins (as server.allowedOrigins), so the origin check of Better Auth lets it
  // through. The `origin` option of the passkey plugin then refuses it.
  const mia = server.invite('mia@example.com', 'Mia', 'member');
  const b = await newBrowser(`http://localhost:${PORT_B}`);
  await b.page.goto(`http://localhost:${PORT_B}/invite/${mia.token}`);
  await statusAfter(b.page, /Choose/);
  await b.page.click('#invite-passkey');
  const otherPort = await statusAfter(b.page, /Signed in|failed/);
  check('check 2: the passkey plugin refuses a registration from a trusted origin other than publicUrl, with the same RP ID',
    otherPort.includes('Passkey registration failed: 400'), otherPort);

  // 127.0.0.1 is not the RP ID localhost: the browser refuses.
  await b.page.goto(`http://127.0.0.1:${PORT_A}/invite/${mia.token}`);
  await statusAfter(b.page, /Choose/);
  await b.page.click('#invite-passkey');
  const ipHost = await statusAfter(b.page, /Signed in|failed/);
  check('check 2: the browser refuses the RP ID localhost on http://127.0.0.1', ipHost.includes('failed in the browser: SecurityError'), ipHost);
  await b.context.close();

  // ---------------------------------------------------------- check 5 and check 4

  // Bob: an administrator who chooses a password.
  const bob = server.invite('bob@example.com', 'Bob', 'admin');
  const bobHttp = client(`http://localhost:${PORT_A}`);
  const accepted = await bobHttp.request('POST', `/auth/invite/${bob.token}`, { password: PASSWORD });
  check('check 5: an administrator who accepts with a password gets no session, and goes to enrollment',
    accepted.status === 200 && accepted.data.enroll === true && !bobHttp.hasSession() && (await sessionsOf(bob.userId)) === 0,
    { status: accepted.status, body: accepted.data, cookies: accepted.setCookies });

  const refused = await client(A).request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD });
  check('check 5: his password sign-in is refused with 403 enrollment_required, and no auth_sessions row exists',
    refused.status === 403 && refused.data.code === 'enrollment_required' && (await sessionsOf(bob.userId)) === 0,
    { status: refused.status, code: refused.data.code, cookies: refused.setCookies });
  check('check 5: the 403 response carries the signed enrollment cookie', refused.setCookies.some((n) => n.endsWith('enroll')), refused.setCookies);

  const noEnroll = await client(A).request('POST', '/auth/enroll/totp', { password: PASSWORD });
  check('check 5: the enrollment endpoints refuse a request without the enrollment cookie', noEnroll.status === 401, noEnroll.status);

  const setup = await bobHttp.request('POST', '/auth/enroll/totp', { password: PASSWORD });
  check('check 4: TOTP enrollment gives an otpauth URI and 10 backup codes',
    setup.status === 200 && setup.data.totpURI?.startsWith('otpauth://totp/Zelkova:bob%40example.com?') && setup.data.backupCodes?.length === 10,
    { status: setup.status, uri: setup.data.totpURI?.replace(/secret=[^&]+/, 'secret=<secret>'), backupCodes: setup.data.backupCodes?.length });
  const secret = secretOf(setup.data.totpURI);
  const row = (await server.pg.query('select secret, backup_codes, verified from auth_two_factors where user_id = $1', [bob.userId])).rows[0];
  const ctx = server.context;
  const decrypted = await symmetricDecrypt({ key: ctx.secretConfig, data: row.secret });
  check('check 4: auth_two_factors.secret holds the secret encrypted with the auth secret, not the secret',
    row.secret !== secret && !row.secret.includes(secret) && decrypted === secret, { storedLength: row.secret.length, verified: row.verified });
  const codes = JSON.parse(await symmetricDecrypt({ key: ctx.secretConfig, data: row.backup_codes }));
  check('check 4: auth_two_factors.backup_codes holds the backup codes encrypted', !row.backup_codes.includes(setup.data.backupCodes[0]) && codes.length === 10);

  const step = Math.ceil(realNow() / 30_000) * 30_000 + 5_000;
  setClock(step);
  const wrong = await bobHttp.request('POST', '/auth/enroll/totp/verify', { code: totp(secret, step + 120_000) });
  const enrolled = await bobHttp.request('POST', '/auth/enroll/totp/verify', { code: totp(secret, step) });
  check('check 5: a wrong first code fails, and the right code ends the enrollment and starts the session',
    wrong.status !== 200 && enrolled.status === 200 && bobHttp.hasSession() && (await sessionsOf(bob.userId)) === 1,
    { wrong: wrong.status, enrolled: enrolled.status });
  const bobUser = (await server.pg.query('select two_factor_enabled from auth_users where id = $1', [bob.userId])).rows[0];
  check('check 4: the enrollment sets auth_users.two_factor_enabled', bobUser.two_factor_enabled === true);

  // The TOTP sign-in after the password, with the clock under control.
  const signInTotp = async (code, body = {}) => {
    const http = client(A);
    const first = await http.request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD, ...body });
    const sessionAfterPassword = http.hasSession();
    const second = await http.request('POST', '/auth/two-factor/verify-totp', { code, ...body });
    return { http, first, sessionAfterPassword, second };
  };
  setClock(step + 30_000);
  const signIn = await signInTotp(totp(secret, step + 30_000));
  check('check 4: the password sign-in answers twoFactorRedirect with no session, and the TOTP step starts the session',
    signIn.first.status === 200 && signIn.first.data.twoFactorRedirect === true && !signIn.sessionAfterPassword &&
      signIn.second.status === 200 && signIn.http.hasSession(),
    { first: signIn.first.data, second: signIn.second.status });
  check('check 4: the body of the TOTP step holds the session token, so withoutSessionToken of the engine must remove it',
    typeof signIn.second.data.token === 'string', Object.keys(signIn.second.data));

  const previous = await signInTotp(totp(secret, step));
  check('check 7: a code of the previous 30-second step still passes (window 1)', previous.second.status === 200, previous.second.status);
  const replay = await signInTotp(totp(secret, step + 30_000));
  info('check 4: the same code a second time in its window', { status: replay.second.status, accepted: replay.second.status === 200 });
  setClock(step + 120_000);
  const late = await signInTotp(totp(secret, step + 30_000));
  check('check 7: the same code 90 seconds later fails with INVALID_CODE', late.second.status === 401 && late.second.data.code === 'INVALID_CODE',
    { status: late.second.status, code: late.second.data.code });
  realClock();

  const trust = await signInTotp(totp(secret, Date.now()), {});
  const trustDevice = await (async () => {
    const http = client(A);
    await http.request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD });
    return http.request('POST', '/auth/two-factor/verify-totp', { code: totp(secret, Date.now()), trustDevice: true });
  })();
  check('check 4: the trial refuses trustDevice, which skips TOTP for 30 days', trust.second.status === 200 && trustDevice.status === 400, trustDevice.status);

  const backup = async (code) => {
    const http = client(A);
    await http.request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD });
    return http.request('POST', '/auth/two-factor/verify-backup-code', { code });
  };
  const firstBackup = await backup(setup.data.backupCodes[0]);
  const reusedBackup = await backup(setup.data.backupCodes[0]);
  check('check 4: a backup code signs in once, and the same code then fails', firstBackup.status === 200 && reusedBackup.status === 401,
    { first: firstBackup.status, again: reusedBackup.status, code: reusedBackup.data.code });

  // Five wrong codes end one sign-in challenge.
  {
    const http = client(A);
    await http.request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD });
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await http.request('POST', '/auth/two-factor/verify-totp', { code: '000000' })).status);
    info('check 4: six wrong TOTP codes in one challenge (rateLimit of Better Auth is off in Zelkova)', statuses);
  }

  // Dave: a member signs in with a password and gets a session at once.
  const dave = server.invite('dave@example.com', 'Dave', 'member');
  const daveHttp = client(A);
  const daveAccept = await daveHttp.request('POST', `/auth/invite/${dave.token}`, { password: PASSWORD });
  const daveSignIn = await client(A).request('POST', '/auth/sign-in/email', { email: 'dave@example.com', password: PASSWORD });
  check('check 5: a member gets a session with only a password', daveAccept.status === 200 && daveHttp.hasSession() && daveSignIn.status === 200);

  // Carol: an administrator who enrolls a passkey on /enroll, in the browser.
  const carol = server.invite('carol@example.com', 'Carol', 'admin');
  const c = await newBrowser(A);
  await c.page.goto(`${A}/invite/${carol.token}`);
  await statusAfter(c.page, /Choose/);
  await c.page.fill('#invite-password', PASSWORD);
  await c.page.click('#invite-password-submit');
  await c.page.waitForURL(`${A}/enroll`);
  // A second client gets its own enrollment cookie now, before Carol has a factor.
  const stale = client(A);
  await stale.request('POST', '/auth/sign-in/email', { email: 'carol@example.com', password: PASSWORD });
  await statusAfter(c.page, /Enroll/);
  await c.page.click('#enroll-passkey');
  const carolStatus = await statusAfter(c.page, /Signed in|failed/);
  check('check 5: an administrator goes to /enroll after the password, registers a passkey there, and then gets a session',
    carolStatus.includes('Signed in as carol@example.com'), carolStatus);
  const staleUse = await stale.request('POST', '/auth/enroll/totp', { password: PASSWORD });
  check('check 5: an enrollment cookie from before the first factor stops working after it', staleUse.status === 401, staleUse.status);
  const carolPassword = await client(A).request('POST', '/auth/sign-in/email', { email: 'carol@example.com', password: PASSWORD });
  check('check 5: an administrator with a passkey and no TOTP who signs in with a password gets 403 passkey_required and no enrollment cookie',
    carolPassword.status === 403 && carolPassword.data.code === 'passkey_required' && !carolPassword.setCookies.some((n) => n.endsWith('enroll')),
    { status: carolPassword.status, code: carolPassword.data.code, cookies: carolPassword.setCookies });

  // The TOTP setup page under the CSP: a canvas passes, a data: image does not.
  await c.page.goto(`${A}/enroll`);
  await statusAfter(c.page, /Enroll/);
  const violations = await c.page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.getContext('2d').fillRect(0, 0, 2, 2);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'rect'));
    document.body.append(canvas, svg);
    const before = window.cspViolations.length;
    const img = document.createElement('img');
    img.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
    document.body.append(img);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { canvasAndSvg: before, dataImage: window.cspViolations.slice(before) };
  });
  check('check 8: a QR code drawn on a canvas or as an SVG element passes the CSP; a data: image breaks img-src',
    violations.canvasAndSvg === 0 && violations.dataImage.some((v) => v.startsWith('img-src')), violations);
  await c.context.close();

  // ------------------------------------------------------- check 6: oauth_query

  const registered = await client(A).request('POST', '/auth/oauth2/register', {
    client_name: 'trial client',
    redirect_uris: ['https://client.zelkova.test/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
  });
  const clientId = registered.data.client_id;
    const verifier = randomBytes(32).toString('base64url');
  const authorizeUrl = `${A}/auth/oauth2/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: 'https://client.zelkova.test/callback',
    scope: 'zelkova',
    state: 'trial-state',
    resource: `${A}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  })}`;

  // Passkey sign-in: Alice, in her browser, with no session.
  await a.page.goto(`${A}/account`);
  await statusAfter(a.page, /Signed in/);
  await a.page.click('#sign-out');
  await statusAfter(a.page, /Sign in/);
  await a.page.goto(authorizeUrl);
  const signInUrl = new URL(a.page.url());
  await statusAfter(a.page, /authorization/);
  await a.page.click('#passkey-sign-in');
  await a.page.waitForURL(/\/consent\?/, { timeout: 10_000 }).catch(() => {});
  check('check 6: passkey sign-in with oauth_query continues the authorization to /consent',
    signInUrl.pathname === '/sign-in' && signInUrl.searchParams.has('sig') && new URL(a.page.url()).pathname === '/consent',
    { signIn: signInUrl.pathname, after: new URL(a.page.url()).pathname });

  // The TOTP step: Bob, over HTTP. Each sign-in gets its own 30-second step.
  let oauthStep = Math.ceil(realNow() / 30_000) * 30_000 + 600_000;
  const signedQuery = async (http) => {
    // Without `Accept: text/html`, the authorize endpoint answers JSON { redirect, url }, not a 302.
    const start = await http.request('GET', authorizeUrl);
    const query = new URL(start.location ?? start.data.url, A).search.slice(1);
    if (!new URLSearchParams(query).has('sig')) throw new Error(`no signed query: ${start.status}`);
    return query;
  };
  {
    setClock((oauthStep += 30_000));
    const http = client(A);
    const query = await signedQuery(http);
    const first = await http.request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD, oauth_query: query });
    const second = await http.request('POST', '/auth/two-factor/verify-totp', { code: totp(secret, Date.now()), oauth_query: query });
    check('check 6: with oauth_query on both steps, the password step asks for TOTP, and the TOTP step answers { redirect, url: /consent }',
      first.data.twoFactorRedirect === true && second.data.redirect === true && new URL(second.data.url, A).pathname === '/consent',
      { first: first.data, second: second.data.url && new URL(second.data.url, A).pathname });
  }
  {
    setClock((oauthStep += 30_000));
    const http = client(A);
    const query = await signedQuery(http);
    await http.request('POST', '/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD, oauth_query: query });
    const second = await http.request('POST', '/auth/two-factor/verify-totp', { code: totp(secret, Date.now()) });
    check('check 6: without oauth_query on the TOTP step, the session starts but the authorization does not continue',
      second.status === 200 && second.data.redirect === undefined, { status: second.status, keys: Object.keys(second.data) });
  }
  realClock();
  {
    const erin = server.invite('erin@example.com', 'Erin', 'admin');
    await client(A).request('POST', `/auth/invite/${erin.token}`, { password: PASSWORD });
    const http = client(A);
    const query = await signedQuery(http);
    const result = await http.request('POST', '/auth/sign-in/email', { email: 'erin@example.com', password: PASSWORD, oauth_query: query });
    check('check 6: an administrator without a second factor gets 403 and no redirect, also with oauth_query',
      result.status === 403 && result.data.redirect === undefined && (await sessionsOf(erin.userId)) === 0, { status: result.status, code: result.data.code });
  }
  await a.context.close();
} finally {
  await server.close();
}

// -------------------------------------- check 2: the origin of an HTTPS publicUrl

{
  const publicUrl = 'https://zelkova.test';
  const httpsServer = await startServer({ publicUrl, ports: [PORT_C] });
  try {
    const zoe = httpsServer.invite('zoe@example.com', 'Zoe', 'owner');
    const z = await newBrowser(publicUrl);
    // Playwright serves https://zelkova.test from the trial server. The page then has an
    // HTTPS origin with no certificate, as behind a proxy that ends TLS.
    await z.context.route(`${publicUrl}/**`, async (route) => {
      const url = new URL(route.request().url());
      const response = await route.fetch({ url: `http://localhost:${PORT_C}${url.pathname}${url.search}` });
      await route.fulfill({ response });
    });
    await z.page.goto(`${publicUrl}/invite/${zoe.token}`);
    await statusAfter(z.page, /Choose/);
    await z.page.click('#invite-passkey');
    const registered = await statusAfter(z.page, /Signed in|failed/);
    await z.page.click('#sign-out');
    await statusAfter(z.page, /Sign in/);
    await z.page.click('#passkey-sign-in');
    const signedIn = await statusAfter(z.page, /Signed in|failed/);
    const rpId = (await z.credentials())[0]?.rpId;
    check('check 2: on the origin of publicUrl https://zelkova.test, registration and sign-in pass with the RP ID zelkova.test',
      registered.includes('Signed in as zoe') && signedIn.includes('Signed in as zoe') && rpId === 'zelkova.test', { registered, signedIn, rpId });
    await z.context.close();
  } finally {
    await httpsServer.close();
  }
}

await browser.close();
info('the server events', events.filter((e) => e.event !== 'auth'));
console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
