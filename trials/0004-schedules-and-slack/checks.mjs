// Trial 0004: the automated checks 1 to 4 of issue #388.
//
// 1. croner: due times in a time zone, and the two clock changes.
// 2. DBOS 5.7.0: the clock changes of its scheduled workflows.
// 3. PGlite: `select ... for update skip locked` on its one connection.
// 4. Better Auth: an access token with the `client_credentials` grant.
//
// Run: node checks.mjs
// The script prints one PASS, FAIL or INFO line for each result, and a RESULT line.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Cron } from 'croner';
import { PGlite } from '@electric-sql/pglite';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { getAuthTables } from 'better-auth/db';
import { jwt } from 'better-auth/plugins';
import { mcp } from '@better-auth/mcp';

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function info(name, detail) {
  console.log(`INFO ${name} ${JSON.stringify(detail)}`);
}
const iso = (dates) => dates.map((d) => new Date(d).toISOString());
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- check 1: croner

function croner(expr, timezone, from, count, options = {}) {
  return iso(new Cron(expr, { timezone, mode: '5-part', paused: true, ...options }).nextRuns(count, from));
}

// 2027 dates: Europe/Berlin goes to summer time on 28 March at 02:00 local time (01:00Z),
// and back to winter time on 31 October at 03:00 local time (01:00Z).
{
  const seoul = croner('0 2 * * *', 'Asia/Seoul', '2027-01-01T00:00:00Z', 3);
  check('check 1: 0 2 * * * in Asia/Seoul is 17:00Z on the day before', same(seoul, [
    '2027-01-01T17:00:00.000Z', '2027-01-02T17:00:00.000Z', '2027-01-03T17:00:00.000Z',
  ]), seoul);

  const spring = croner('30 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', 2);
  check('check 1: 30 2 * * * in Europe/Berlin fires once at 03:00 local (01:00Z) on the spring day', same(spring, [
    '2027-03-28T01:00:00.000Z', '2027-03-29T00:30:00.000Z',
  ]), spring);

  const autumn = croner('30 2 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z', 2);
  check('check 1: 30 2 * * * in Europe/Berlin fires once (02:30 CEST, 00:30Z) on the autumn day', same(autumn, [
    '2027-10-31T00:30:00.000Z', '2027-11-01T01:30:00.000Z',
  ]), autumn);

  // An interval job: croner follows Vixie cron, not SPECS (Scheduled tasks, Time).
  const intervalAutumn = croner('*/30 * * * *', 'Europe/Berlin', '2027-10-30T23:45:00Z', 4);
  check('check 1: croner fires */30 * * * * on both 02:00 and both 02:30 of the autumn day (SPECS: once)', same(intervalAutumn, [
    '2027-10-31T00:00:00.000Z', '2027-10-31T00:30:00.000Z', '2027-10-31T01:00:00.000Z', '2027-10-31T01:30:00.000Z',
  ]), intervalAutumn);

  const intervalSpring = croner('15 * * * *', 'Europe/Berlin', '2027-03-28T00:00:00Z', 2);
  check('check 1: croner skips 02:15 of 15 * * * * on the spring day (SPECS: 03:00)', same(intervalSpring, [
    '2027-03-28T00:15:00.000Z', '2027-03-28T01:15:00.000Z',
  ]), intervalSpring);

  const list = croner('30 1,2 * * *', 'Europe/Berlin', '2027-10-30T22:00:00Z', 3);
  const listFixed = croner('30 1,2 * * *', 'Europe/Berlin', '2027-10-30T22:00:00Z', 3, { fixedTimeRule: 'no-wildcard' });
  check('check 1: croner fires 30 1,2 * * * twice at 02:30 by default, and once with fixedTimeRule no-wildcard',
    same(list, ['2027-10-30T23:30:00.000Z', '2027-10-31T00:30:00.000Z', '2027-10-31T01:30:00.000Z']) &&
      same(listFixed, ['2027-10-30T23:30:00.000Z', '2027-10-31T00:30:00.000Z', '2027-11-01T00:30:00.000Z']),
    { list, listFixed });

  let badZone;
  try {
    new Cron('0 2 * * *', { timezone: 'Mars/Base', paused: true }).nextRun();
  } catch (error) {
    badZone = error.message.slice(0, 60);
  }
  check('check 1: croner throws on an unknown time zone at the first nextRun', badZone !== undefined, badZone);

  let sixFields;
  try {
    new Cron('0 0 2 * * *', { mode: '5-part', paused: true });
  } catch (error) {
    sixFields = error.message.slice(0, 60);
  }
  check("check 1: mode '5-part' refuses a pattern with seconds", sixFields !== undefined, sixFields);
}

// The code that the scheduler adds for SPECS (Scheduled tasks, Time). It runs croner in UTC on the
// local clock times of the zone, and maps each local time to an instant: a local
// time that occurs twice maps to its first instant, and a local time in a gap maps to
// the end of the gap. Croner in UTC has no clock change, so it applies no rule of its own.

const formats = new Map();
/** The local clock time of `ms` in `zone`, as a UTC timestamp, to the minute. */
function wallOf(ms, zone) {
  let format = formats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    });
    formats.set(zone, format);
  }
  const p = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

/** The first instant whose local time is `wall`, or the end of the gap that holds `wall`. */
function instantOf(wall, zone) {
  const day = 86_400_000;
  const before = wallOf(wall - day, zone) - (wall - day);
  const after = wallOf(wall + day, zone) - (wall + day);
  const hits = [wall - before, wall - after].filter((ms) => wallOf(ms, zone) === wall);
  if (hits.length > 0) return Math.min(...hits);
  // A gap: the local time jumps from before `wall` to after it between these instants.
  let low = wall - after;
  let high = wall - before;
  while (high - low > 60_000) {
    const middle = low + Math.floor((high - low) / 120_000) * 60_000;
    if (wallOf(middle, zone) < wall) low = middle;
    else high = middle;
  }
  return high;
}

/** The next due time of `expr` in `zone` after the instant `after`, as SPECS (Scheduled tasks, Time) states. */
function nextDue(expr, zone, after) {
  const cron = new Cron(expr, { timezone: 'UTC', mode: '5-part', paused: true });
  let wall = wallOf(after, zone);
  for (;;) {
    wall = cron.nextRun(new Date(wall)).getTime();
    const due = instantOf(wall, zone);
    if (due > after) return due;
  }
}

function dueTimes(expr, zone, from, count) {
  const out = [];
  let after = Date.parse(from);
  while (out.length < count) {
    after = nextDue(expr, zone, after);
    out.push(after);
  }
  return iso(out);
}

{
  const cases = [
    ['0 2 * * *', 'Asia/Seoul', '2027-01-01T00:00:00Z', ['2027-01-01T17:00:00.000Z', '2027-01-02T17:00:00.000Z']],
    ['30 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', ['2027-03-28T01:00:00.000Z', '2027-03-29T00:30:00.000Z']],
    ['30 2 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z', ['2027-10-31T00:30:00.000Z', '2027-11-01T01:30:00.000Z']],
    // 02:00 and 02:30 fire once, in the first pass. The next due time is 03:00 CET.
    ['*/30 * * * *', 'Europe/Berlin', '2027-10-30T23:45:00Z',
      ['2027-10-31T00:00:00.000Z', '2027-10-31T00:30:00.000Z', '2027-10-31T02:00:00.000Z']],
    // 02:15 is in the gap, so it fires at 03:00 CEST (01:00Z). Then 03:15.
    ['15 * * * *', 'Europe/Berlin', '2027-03-28T00:00:00Z',
      ['2027-03-28T00:15:00.000Z', '2027-03-28T01:00:00.000Z', '2027-03-28T01:15:00.000Z']],
    // 02:00 and 02:30 are both in the gap, and both map to 03:00. 03:00 fires once.
    ['*/30 * * * *', 'Europe/Berlin', '2027-03-28T00:15:00Z',
      ['2027-03-28T00:30:00.000Z', '2027-03-28T01:00:00.000Z', '2027-03-28T01:30:00.000Z']],
    // A start in the second pass of the repeated hour: 02:30 has fired already in the first pass.
    ['30 2 * * *', 'Europe/Berlin', '2027-10-31T01:10:00Z', ['2027-11-01T01:30:00.000Z']],
  ];
  for (const [expr, zone, from, expected] of cases) {
    const got = dueTimes(expr, zone, from, expected.length);
    check(`check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for ${expr} in ${zone} from ${from}`, same(got, expected), got);
  }
}

// ------------------------------------------------- check 2: DBOS scheduled workflows

{
  // The matcher of DBOS scheduled workflows. The package exports no path to it, so
  // the trial loads the file next to the main module.
  const require = createRequire(import.meta.url);
  const dbosDir = dirname(require.resolve('@dbos-inc/dbos-sdk'));
  const { TimeMatcher } = require(join(dbosDir, 'scheduler', 'crontab.js'));
  const nexts = (expr, zone, from, count) => {
    const matcher = new TimeMatcher(expr, zone);
    const out = [];
    let at = Date.parse(from);
    while (out.length < count) {
      at = matcher.nextWakeupTime(at).getTime();
      out.push(at);
    }
    return iso(out);
  };
  const seoul = nexts('0 2 * * *', 'Asia/Seoul', '2027-01-01T00:00:00Z', 2);
  check('check 2: DBOS cronTimezone gives 0 2 * * * in Asia/Seoul', same(seoul, ['2027-01-01T17:00:00.000Z', '2027-01-02T17:00:00.000Z']), seoul);
  const spring = nexts('30 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', 2);
  info('check 2: DBOS 30 2 * * * in Europe/Berlin from the spring day (SPECS: 2027-03-28T01:00Z)', spring);
  const autumn = nexts('30 2 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z', 3);
  info('check 2: DBOS 30 2 * * * in Europe/Berlin from the autumn day (SPECS: once on 2027-10-31)', autumn);
}

// ------------------------------------------------------- check 3: PGlite skip locked

{
  const db = await PGlite.create();
  const version = (await db.query('select version()')).rows[0].version;
  info('check 3: PGlite', { package: '0.6.0', version });
  await db.exec(`
    create table schedules (
      id text primary key,
      enabled boolean not null default true,
      next_due_at timestamptz
    );
    create index schedules_due on schedules (next_due_at) where enabled;
    insert into schedules values
      ('sch_1', true, now() - interval '2 minutes'),
      ('sch_2', true, now() - interval '1 minute'),
      ('sch_3', true, now() + interval '1 hour'),
      ('sch_4', false, now() - interval '1 minute');
  `);
  const claim = `select id from schedules where enabled and next_due_at <= now()
    order by next_due_at for update skip locked limit 50`;

  // The tick of one instance: claim the due rows, then move next_due_at, in one transaction.
  const tick = (name) =>
    db.transaction(async (tx) => {
      const ids = (await tx.query(claim)).rows.map((row) => row.id);
      for (const id of ids) await tx.query(`update schedules set next_due_at = now() + interval '1 day' where id = $1`, [id]);
      return { name, ids };
    });
  // Two ticks at the same moment, as two timers on one instance. PGlite has one
  // connection, so its transactions run one after the other.
  const [first, second] = await Promise.all([tick('first'), tick('second')]);
  check('check 3: select ... for update skip locked runs on PGlite and claims the due rows in order',
    same(first.ids, ['sch_1', 'sch_2']), first);
  check('check 3: a second tick at the same moment waits for the first, and then claims nothing', same(second.ids, []), second);

  const plan = (await db.query(`explain ${claim}`)).rows.map((row) => row['QUERY PLAN']).join(' | ');
  info('check 3: the plan of the claim', plan);
  await db.close();
}

// ------------------------------------- check 4: Better Auth client_credentials grant

{
  const publicUrl = 'http://localhost:8080';
  const apiUrl = `${publicUrl}/v1`;
  const adminEmail = 'admin@example.com';
  const adminPassword = randomBytes(12).toString('hex');
  const mcpUrl = `${publicUrl}/mcp`;
  const authOptions = {
    baseURL: publicUrl,
    basePath: '/auth',
    secret: randomBytes(32).toString('hex'),
    emailAndPassword: { enabled: true, disableSignUp: true },
    // Some of the paths that Zelkova turns off (OAUTH_DISABLED_PATHS in packages/core/src/identity/engine/oauth.ts).
    disabledPaths: ['/token', '/oauth2/register', '/oauth2/create-client', '/oauth2/update-client', '/oauth2/delete-client'],
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: '/sign-in',
        consentPage: '/consent',
        resource: mcpUrl,
        resources: [apiUrl],
        clientRegistrationDefaultResources: [mcpUrl, apiUrl],
        scopes: ['zelkova', 'offline_access'],
        grantTypes: ['authorization_code', 'refresh_token', 'client_credentials'],
        // Each client action needs this hook to return true, and `client_credentials_scopes`
        // needs the hook to exist. Zelkova lets only an administrator through.
        clientPrivileges: ({ user }) => user.email === adminEmail,
      }),
    ],
  };
  const memory = Object.fromEntries(Object.keys(getAuthTables(authOptions)).map((model) => [model, []]));
  const auth = betterAuth({ ...authOptions, database: memoryAdapter(memory) });
  const post = (path, body, headers = {}) =>
    auth.handler(new Request(`${publicUrl}/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: publicUrl, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }));

  // Sign-up is off, so the trial makes the administrator and a member directly, and signs in.
  const ctx = await auth.$context;
  const signIn = async (email) => {
    const user = await ctx.internalAdapter.createUser({ email, name: email, emailVerified: true });
    await ctx.internalAdapter.linkAccount({
      userId: user.id, providerId: 'credential', accountId: user.id, password: await ctx.password.hash(adminPassword),
    });
    const { headers } = await auth.api.signInEmail({ body: { email, password: adminPassword }, returnHeaders: true });
    return { user, headers: new Headers({ cookie: headers.get('set-cookie').split(';')[0] }) };
  };
  const admin = await signIn(adminEmail);
  const member = await signIn('member@example.com');

  const clientBody = {
    client_name: 'svc: nightly report',
    grant_types: ['client_credentials'],
    response_types: [],
    token_endpoint_auth_method: 'client_secret_basic',
    client_credentials_scopes: ['zelkova'],
    resources: [apiUrl],
    metadata: { zelkovaAccountId: 'acc_service_1' },
  };
  let noSession;
  try {
    await auth.api.adminCreateOAuthClient({ body: clientBody });
  } catch (error) {
    noSession = error.statusCode;
  }
  let asMember;
  try {
    await auth.api.adminCreateOAuthClient({ body: clientBody, headers: member.headers });
  } catch (error) {
    asMember = error.statusCode;
  }
  check('check 4: adminCreateOAuthClient needs a session, and clientPrivileges refuses a member', noSession === 401 && asMember === 401,
    { noSession, asMember });

  // The server creates the client with a server-only endpoint, as the administrator.
  // An HTTP request cannot reach this endpoint.
  const created = await auth.api.adminCreateOAuthClient({ body: clientBody, headers: admin.headers });
  const { client_id: clientId, client_secret: clientSecret } = created;
  check('check 4: auth.api.adminCreateOAuthClient makes a confidential client with only client_credentials',
    typeof clientId === 'string' && typeof clientSecret === 'string' && same(created.grant_types, ['client_credentials']),
    { grant_types: created.grant_types, token_endpoint_auth_method: created.token_endpoint_auth_method, client_credentials_scopes: created.client_credentials_scopes, secretLength: clientSecret?.length });

  const httpCreate = await post('/admin/oauth2/create-client', { grant_types: ['client_credentials'] });
  const httpCreatePublic = await post('/oauth2/create-client', { redirect_uris: ['http://localhost/cb'] });
  check('check 4: HTTP gets 404 on /auth/admin/oauth2/create-client (SERVER_ONLY) and on the disabled /auth/oauth2/create-client',
    httpCreate.status === 404 && httpCreatePublic.status === 404, { admin: httpCreate.status, createClient: httpCreatePublic.status });

  const row = memory.oauthClient.find((client) => client.clientId === clientId);
  info('check 4: the stored client', {
    userId: row.userId === admin.user.id ? '<the administrator>' : row.userId, grantTypes: row.grantTypes,
    clientCredentialsScopes: row.clientCredentialsScopes, metadata: row.metadata,
  });
  const sha256 = createHash('sha256').update(clientSecret).digest('base64url');
  check('check 4: Better Auth stores the secret as base64url(SHA-256(secret)), not the secret',
    row.clientSecret === sha256 && row.clientSecret !== clientSecret, { storedLength: row.clientSecret.length });

  const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
  const form = (fields) => new URLSearchParams(fields).toString();
  const tokenRequest = (fields, authorization = basic) =>
    post('/oauth2/token', form(fields), { 'content-type': 'application/x-www-form-urlencoded', authorization });

  const response = await tokenRequest({ grant_type: 'client_credentials', resource: apiUrl });
  const body = await response.json();
  const claims = body.access_token?.split('.').length === 3
    ? JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url').toString())
    : null;
  check('check 4: the token endpoint issues a JWT for the resource <url>/v1 with client_credentials',
    response.status === 200 && claims?.aud === apiUrl,
    { status: response.status, token_type: body.token_type, expires_in: body.expires_in, scope: body.scope, refresh: 'refresh_token' in body });
  info('check 4: the claims of the token', claims && {
    sub: claims.sub, aud: claims.aud, azp: claims.azp, client_id: claims.client_id, scope: claims.scope, iss: claims.iss, sid: claims.sid ?? null,
  });
  check('check 4: sub, azp and client_id are all the client ID; the token names no user', claims?.sub === clientId && claims?.azp === clientId && claims?.client_id === clientId);

  const audOf = (token) => (token?.split('.').length === 3 ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).aud : null);
  const mcpToken = await tokenRequest({ grant_type: 'client_credentials', resource: mcpUrl });
  const mcpBody = await mcpToken.json();
  info('check 4: a client_credentials request for <url>/mcp, with the client linked only to /v1', {
    status: mcpToken.status, aud: audOf(mcpBody.access_token), error: mcpBody.error,
  });

  const noResource = await tokenRequest({ grant_type: 'client_credentials' });
  const noResourceBody = await noResource.json();
  info('check 4: a client_credentials request with no resource', {
    status: noResource.status, jwt: noResourceBody.access_token?.split('.').length === 3,
  });

  const wrongSecret = await tokenRequest({ grant_type: 'client_credentials', resource: apiUrl },
    `Basic ${Buffer.from(`${clientId}:wrong`).toString('base64')}`);
  check('check 4: a wrong secret fails with invalid_client', wrongSecret.status === 401 || (await wrongSecret.clone().json()).error === 'invalid_client',
    { status: wrongSecret.status, error: (await wrongSecret.json()).error });

  const offline = await tokenRequest({ grant_type: 'client_credentials', resource: apiUrl, scope: 'offline_access' });
  check('check 4: client_credentials refuses the scope offline_access', offline.status === 400, { status: offline.status, error: (await offline.json()).error });

  const code = await tokenRequest({ grant_type: 'authorization_code', code: 'x', redirect_uri: 'http://localhost/cb', code_verifier: 'x'.repeat(43) });
  const codeError = (await code.json()).error;
  check('check 4: the client cannot use the authorization_code grant', codeError === 'unauthorized_client', { status: code.status, error: codeError });
}

console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
