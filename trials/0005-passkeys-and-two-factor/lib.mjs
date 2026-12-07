// Trial 0005: the server that checks.mjs and manual.mjs start.
//
// The server holds Better Auth 1.7.29 with the plugins `passkey` (@better-auth/passkey),
// `twoFactor`, `jwt` and `mcp` on PGlite, and a small console: the pages /sign-in,
// /invite/<token>, /enroll, /account and /consent. It sends the
// Content-Security-Policy of SPECS.md (Console, part 4) with each response.
//
// The plugin `zelkova-trial` holds the rules that #484 must build:
// - an invitation accepts a password or a passkey as its first credential;
// - an owner or an administrator gets no session without a second factor, and
//   goes to /enroll with a short-lived enrollment cookie.
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';
import { betterAuth } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { getMigrations } from 'better-auth/db/migration';
import { jwt, twoFactor } from 'better-auth/plugins';
import { mcp } from '@better-auth/mcp';
import { passkey } from '@better-auth/passkey';
import { Kysely, PostgresDialect } from 'kysely';

const here = dirname(fileURLToPath(import.meta.url));

/** The policy of SPECS.md (Console, part 4), unchanged. */
export const CSP = "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'";

/** The file of the committed migration. checks.mjs compares it with the generator. */
export const MIGRATION_FILE = join(here, 'migration.sql');

// ------------------------------------------------------------------ the database

/** A Kysely instance on one PGlite. PGlite runs one query at a time. */
export async function openDatabase() {
  const pg = await PGlite.create();
  const client = {
    async query(sql, parameters) {
      const result = await pg.query(sql, parameters);
      return { command: sql.trim().split(/\s/, 1)[0].toUpperCase(), rowCount: result.affectedRows ?? result.rows.length, rows: result.rows };
    },
    release() {},
  };
  const pool = { connect: async () => client, end: async () => {} };
  const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
  return { pg, db };
}

// --------------------------------------------------------------- the auth tables

/** `credentialID` becomes `credential_id`, and `userId` becomes `user_id`. */
const snake = (name) => name.replace(/[A-Z]+/g, (upper, at) => `${at === 0 ? '' : '_'}${upper.toLowerCase()}`);
const columns = (...fields) => Object.fromEntries(fields.map((field) => [field, snake(field)]));

/** The core tables of Zelkova (`202611260210_identity_auth-tables`), as in `betterAuthOptions`. */
const CORE_TABLES = {
  user: { modelName: 'auth_users', fields: columns('emailVerified', 'createdAt', 'updatedAt') },
  session: { modelName: 'auth_sessions', fields: columns('expiresAt', 'createdAt', 'updatedAt', 'ipAddress', 'userAgent', 'userId') },
  account: {
    modelName: 'auth_credentials',
    fields: columns('accountId', 'providerId', 'userId', 'accessToken', 'refreshToken', 'idToken', 'accessTokenExpiresAt', 'refreshTokenExpiresAt', 'createdAt', 'updatedAt'),
  },
  verification: { modelName: 'auth_verifications', fields: columns('expiresAt', 'createdAt', 'updatedAt') },
};

/** The options of the two new plugins: the table names and the columns of SPECS.md (Identity, part 3). */
export const PASSKEY_SCHEMA = {
  passkey: { modelName: 'auth_passkeys', fields: columns('publicKey', 'userId', 'credentialID', 'deviceType', 'backedUp', 'createdAt') },
};
export const TWO_FACTOR_SCHEMA = {
  user: { fields: columns('twoFactorEnabled') },
  twoFactor: { modelName: 'auth_two_factors', fields: columns('backupCodes', 'userId', 'failedVerificationCount', 'lockedUntil') },
};

// ------------------------------------------------------------------ the options

/** The system roles that need a second factor (SPECS.md, Identity, part 4). */
const MFA_ROLES = new Set(['owner', 'admin']);

/**
 * The paths that prove a second factor or a passkey. Only these paths can start a
 * session for an owner or an administrator.
 */
const FACTOR_PATHS = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/passkey/verify-authentication',
  '/passkey/verify-registration',
  '/enroll/totp/verify',
]);

/**
 * The options of Better Auth for the trial.
 *
 * @param {object} input
 * @param {string} input.publicUrl the origin of `server.publicUrl`
 * @param {Kysely<never>} input.db
 * @param {string} input.secret
 * @param {boolean} [input.withNewPlugins] false gives the tables of Zelkova today
 * @param {TrialState} [input.state]
 */
export function trialOptions({ publicUrl, db, secret, withNewPlugins = true, state = newState() }) {
  const plugins = [
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: '/sign-in',
      consentPage: '/consent',
      resource: `${publicUrl}/mcp`,
      resources: [`${publicUrl}/v1`],
      scopes: ['zelkova', 'offline_access'],
      // Zelkova turns registration off and uses CIMD. The trial registers one test
      // client, so check 6 can start an authorization.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
    }),
  ];
  if (withNewPlugins) {
    plugins.push(
      passkey({
        rpName: 'Zelkova',
        // The default is already the host of baseURL and the origin of baseURL. The
        // trial names both, as #484 should.
        rpID: new URL(publicUrl).hostname,
        origin: new URL(publicUrl).origin,
        schema: PASSKEY_SCHEMA,
        registration: {
          // The first passkey of an invitation and the passkey of an enrollment have
          // no session. `resolveUser` finds the person from the invitation token or
          // from the enrollment cookie. A signed-in person still uses the session.
          requireSession: false,
          resolveUser: async ({ ctx, context }) => resolveRegistrationUser(ctx, context, state),
          afterVerification: async ({ ctx, user, context }) => finishRegistration(ctx, user, context, state),
        },
      }),
      twoFactor({ issuer: 'Zelkova', schema: TWO_FACTOR_SCHEMA }),
      trialPlugin(state),
    );
  }
  return {
    appName: 'Zelkova',
    baseURL: publicUrl,
    basePath: '/auth',
    secret,
    plugins,
    database: { db, type: 'postgres' },
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12 },
    ...CORE_TABLES,
    session: { ...CORE_TABLES.session, cookieCache: { enabled: false } },
    account: { ...CORE_TABLES.account, accountLinking: { enabled: false } },
    advanced: { useSecureCookies: true, defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: 'lax' } },
    databaseHooks: withNewPlugins ? { session: { create: { before: (session, ctx) => checkSecondFactor(session, ctx, state) } } } : undefined,
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    logger: process.env.TRIAL_DEBUG ? { level: 'debug' } : { disabled: true },
  };
}

/**
 * @typedef {object} TrialState
 * @property {Map<string, string>} roles the system role of each user ID
 * @property {Map<string, {userId: string, email: string, name: string, role: string, usedAt: Date | null}>} invitations
 * @property {{ auth: any }} holder the Better Auth instance, for the calls of the enrollment endpoints
 * @property {(event: string, data?: object) => void} log
 */
export function newState() {
  return { roles: new Map(), invitations: new Map(), holder: { auth: null }, log: () => {} };
}

// ------------------------------------------------- the hook of the second factor

/**
 * Item 5: Better Auth issues each session through `internalAdapter.createSession`,
 * and the `session.create.before` hook runs for each one. The hook finds the
 * endpoint as its second argument, from the async context of Better Auth. For an owner or an administrator,
 * it allows only the paths that prove a factor. A password sign-in of an account with
 * TOTP is the one exception: the `twoFactor` plugin deletes that session at once and
 * asks for the code.
 */
async function checkSecondFactor(session, ctx, state) {
  const role = state.roles.get(session.userId) ?? 'member';
  if (!MFA_ROLES.has(role)) return;
  // A session from a call outside an endpoint: the enrollment endpoints below create
  // one for the call of a plugin endpoint, and delete it after the call.
  if (!ctx || ctx.path?.startsWith('/enroll/')) return;
  if (FACTOR_PATHS.has(ctx.path)) return;
  const user = await ctx.context.internalAdapter.findUserById(session.userId);
  if (ctx.path === '/sign-in/email' && user?.twoFactorEnabled) return;
  const passkeys = await ctx.context.adapter.count({ model: 'passkey', where: [{ field: 'userId', value: session.userId }] });
  state.log('session.refused', { path: ctx.path, role, passkeys });
  // Only an account with no factor gets the enrollment cookie. With a passkey, the
  // cookie would let a password alone enroll TOTP and get a session.
  if (passkeys === 0) await startEnrollment(ctx, session.userId);
  throw new APIError('FORBIDDEN', {
    code: passkeys > 0 ? 'passkey_required' : 'enrollment_required',
    message: passkeys > 0
      ? 'An administrator signs in with a passkey or a TOTP code.'
      : 'An administrator needs a passkey or TOTP. Enroll one at /enroll.',
  });
}

const ENROLL_COOKIE = 'enroll';
const ENROLL_SECONDS = 600;

/** Sets the signed enrollment cookie. Its verification row holds the user ID for 10 minutes. */
async function startEnrollment(ctx, userId) {
  const identifier = `enroll-${randomBytes(20).toString('base64url')}`;
  await ctx.context.internalAdapter.createVerificationValue({
    identifier,
    value: userId,
    expiresAt: new Date(Date.now() + ENROLL_SECONDS * 1000),
  });
  const cookie = ctx.context.createAuthCookie(ENROLL_COOKIE, { maxAge: ENROLL_SECONDS });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
}

/** The user ID of the enrollment cookie, or null. The account must still have no factor. */
async function enrollmentOf(ctx) {
  const cookie = ctx.context.createAuthCookie(ENROLL_COOKIE);
  const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (typeof identifier !== 'string' || identifier === '') return null;
  const row = await ctx.context.internalAdapter.findVerificationValue(identifier);
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  // A cookie from before the first factor stops at that factor. Otherwise a person with
  // only the password could keep an old cookie and add a second factor later.
  const user = await ctx.context.internalAdapter.findUserById(row.value);
  const passkeys = await ctx.context.adapter.count({ model: 'passkey', where: [{ field: 'userId', value: row.value }] });
  if (!user || user.twoFactorEnabled || passkeys > 0) return null;
  return { identifier, userId: row.value };
}

// ------------------------------------------------ the passkey without a session

/** Item 3 and item 5: the person of a passkey registration without a session. */
async function resolveRegistrationUser(ctx, context, state) {
  if (typeof context === 'string' && context.startsWith('invite:')) {
    const invitation = state.invitations.get(context.slice('invite:'.length));
    if (!invitation || invitation.usedAt !== null) throw new APIError('NOT_FOUND', { code: 'not_found', message: 'Unknown invitation.' });
    return { id: invitation.userId, name: invitation.email, displayName: invitation.name };
  }
  if (context === 'enroll') {
    const enrollment = await enrollmentOf(ctx);
    if (enrollment === null) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'Sign in again.' });
    const user = await ctx.context.internalAdapter.findUserById(enrollment.userId);
    return { id: user.id, name: user.email, displayName: user.name };
  }
  throw new APIError('UNAUTHORIZED', { code: 'unauthenticated', message: 'A session, an invitation or an enrollment is necessary.' });
}

/**
 * Runs after the check of the attestation, before the plugin writes the passkey.
 * The plugin keeps `context` on the server, in the verification row of the challenge.
 */
async function finishRegistration(ctx, user, context, state) {
  if (typeof context === 'string' && context.startsWith('invite:')) {
    const token = context.slice('invite:'.length);
    const invitation = state.invitations.get(token);
    if (!invitation || invitation.usedAt !== null || invitation.userId !== user.id) {
      throw new APIError('NOT_FOUND', { code: 'not_found', message: 'Unknown invitation.' });
    }
    // Step 3 of the invitation flow: the user row first, then the invitation.
    const adapter = ctx.context.internalAdapter;
    if ((await adapter.findUserById(invitation.userId)) === null) {
      await adapter.createUser({ id: invitation.userId, email: invitation.email, name: invitation.name, emailVerified: true });
    }
    invitation.usedAt = new Date();
    state.log('invitation.accepted', { with: 'passkey', role: invitation.role });
    return { userId: invitation.userId };
  }
  if (context === 'enroll') {
    const enrollment = await enrollmentOf(ctx);
    if (enrollment === null || enrollment.userId !== user.id) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'Sign in again.' });
    await ctx.context.internalAdapter.deleteVerificationByIdentifier(enrollment.identifier);
    state.log('enrollment.done', { with: 'passkey' });
    return { userId: user.id };
  }
  return undefined;
}

// ------------------------------------------------------------ the trial plugin

function trialPlugin(state) {
  /**
   * Calls a plugin endpoint that needs a session, with a session that only this
   * process sees. The engine of Zelkova does the same for `adminCreateOAuthClient`.
   */
  const asUser = async (ctx, userId, call) => {
    const session = await ctx.context.internalAdapter.createSession(userId, false);
    const signature = createHmac('sha256', ctx.context.secret).update(session.token).digest('base64');
    const headers = new Headers({ cookie: `${ctx.context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}` });
    try {
      return await call(headers);
    } finally {
      // `verify-totp` replaces the session, so the trial deletes each session of the user.
      await ctx.context.internalAdapter.deleteUserSessions(userId);
    }
  };

  const tokenOf = (ctx) => String(ctx.params?.token ?? '');

  return {
    id: 'zelkova-trial',
    endpoints: {
      trialInvitation: createAuthEndpoint('/invite/:token', { method: 'GET' }, async (ctx) => {
        const invitation = state.invitations.get(tokenOf(ctx));
        if (!invitation || invitation.usedAt !== null) throw new APIError('NOT_FOUND', { code: 'not_found', message: 'Unknown invitation.' });
        return ctx.json({ email: invitation.email, displayName: invitation.name, role: invitation.role });
      }),

      // The password path of an invitation. An owner or an administrator gets no session
      // here: the response sends the person to /enroll.
      trialAcceptInvitation: createAuthEndpoint('/invite/:token', { method: 'POST' }, async (ctx) => {
        const invitation = state.invitations.get(tokenOf(ctx));
        if (!invitation || invitation.usedAt !== null) throw new APIError('NOT_FOUND', { code: 'not_found', message: 'Unknown invitation.' });
        const password = ctx.body?.password;
        if (typeof password !== 'string' || password.length < 12) throw new APIError('BAD_REQUEST', { code: 'invalid_input', message: 'Short password.' });
        const adapter = ctx.context.internalAdapter;
        let user = await adapter.findUserById(invitation.userId);
        if (user === null) user = await adapter.createUser({ id: invitation.userId, email: invitation.email, name: invitation.name, emailVerified: true });
        await adapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: await ctx.context.password.hash(password) });
        invitation.usedAt = new Date();
        state.log('invitation.accepted', { with: 'password', role: invitation.role });
        if (MFA_ROLES.has(invitation.role)) {
          await startEnrollment(ctx, user.id);
          return ctx.json({ enroll: true });
        }
        const session = await adapter.createSession(user.id, false);
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ accountId: user.id });
      }),

      // TOTP enrollment without a session: step 1 gives the secret and the backup codes.
      trialEnrollTotp: createAuthEndpoint('/enroll/totp', { method: 'POST' }, async (ctx) => {
        const enrollment = await enrollmentOf(ctx);
        if (enrollment === null) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'Sign in again.' });
        const password = String(ctx.body?.password ?? '');
        const result = await asUser(ctx, enrollment.userId, (headers) =>
          state.holder.auth.api.enableTwoFactor({ headers, body: { password } }));
        return ctx.json({ totpURI: result.totpURI, backupCodes: result.backupCodes });
      }),

      // TOTP enrollment without a session: step 2 checks the first code and starts the session.
      trialEnrollTotpVerify: createAuthEndpoint('/enroll/totp/verify', { method: 'POST' }, async (ctx) => {
        const enrollment = await enrollmentOf(ctx);
        if (enrollment === null) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'Sign in again.' });
        const code = String(ctx.body?.code ?? '');
        await asUser(ctx, enrollment.userId, (headers) => state.holder.auth.api.verifyTOTP({ headers, body: { code } }));
        await ctx.context.internalAdapter.deleteVerificationByIdentifier(enrollment.identifier);
        const user = await ctx.context.internalAdapter.findUserById(enrollment.userId);
        const session = await ctx.context.internalAdapter.createSession(user.id, false);
        await setSessionCookie(ctx, { session, user });
        state.log('enrollment.done', { with: 'totp' });
        return ctx.json({ accountId: user.id });
      }),
    },
    hooks: {
      before: [
        {
          // A trusted device skips TOTP for 30 days. SPECS.md has no such rule, so the trial refuses it.
          matcher: (ctx) => ctx.path?.startsWith('/two-factor/verify-') ?? false,
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.body?.trustDevice) throw new APIError('BAD_REQUEST', { code: 'invalid_input', message: 'trustDevice is off.' });
          }),
        },
      ],
    },
  };
}

// ------------------------------------------------------------------ the server

const PAGES = new Set(['/', '/sign-in', '/enroll', '/account', '/consent']);
const ASSETS = {
  '/assets/app.js': () => readFileSync(join(here, 'app.js')),
  // The package exports no path to its browser bundle, so the trial reads the file.
  '/assets/webauthn.js': () => readFileSync(join(here, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js')),
};

/**
 * Starts the trial server.
 *
 * @param {object} input
 * @param {string} input.publicUrl the value of `server.publicUrl`
 * @param {number[]} input.ports each port to listen on, on 127.0.0.1
 * @param {string[]} [input.trustedOrigins] more origins for the origin check of Better Auth, as `server.allowedOrigins`
 * @param {(event: string, data?: object) => void} [input.log]
 */
export async function startServer({ publicUrl, ports, trustedOrigins = [], log = () => {} }) {
  const { pg, db } = await openDatabase();
  const secret = randomBytes(32).toString('hex');
  const state = newState();
  state.log = log;

  // The tables of Zelkova today, then the committed migration of the trial.
  await (await getMigrations(trialOptions({ publicUrl, db, secret, withNewPlugins: false }))).runMigrations();
  await pg.exec(readFileSync(MIGRATION_FILE, 'utf8'));

  const auth = betterAuth({ ...trialOptions({ publicUrl, db, secret, state }), trustedOrigins });
  state.holder.auth = auth;
  const context = await auth.$context;

  const handle = async (req, res) => {
    const url = new URL(req.url, publicUrl);
    const headers = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' };
    if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/.well-known/')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const request = new Request(new URL(url.pathname + url.search, publicUrl), {
        method: req.method,
        headers: Object.entries(req.headers).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v]),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      });
      const response = await auth.handler(request);
      if (url.pathname.startsWith('/auth/')) log('auth', { method: req.method, path: url.pathname, status: response.status });
      const out = { ...headers };
      response.headers.forEach((value, key) => {
        if (key !== 'set-cookie') out[key] = value;
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) out['set-cookie'] = cookies;
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const asset = ASSETS[url.pathname];
    if (asset) {
      res.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8' });
      res.end(asset());
      return;
    }
    if (PAGES.has(url.pathname) || url.pathname.startsWith('/invite/')) {
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
      res.end(readFileSync(join(here, 'index.html')));
      return;
    }
    if (url.pathname === '/callback') {
      res.writeHead(200, { ...headers, 'content-type': 'text/plain' });
      res.end('callback');
      return;
    }
    res.writeHead(404, headers);
    res.end();
  };

  const servers = [];
  for (const port of ports) {
    const server = createServer((req, res) => {
      handle(req, res).catch((error) => {
        console.error(error);
        res.writeHead(500);
        res.end();
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    servers.push(server);
  }

  return {
    auth,
    context,
    pg,
    state,
    /** Creates an invitation. Returns the token. */
    invite(email, name, role) {
      const token = randomBytes(32).toString('base64url');
      const userId = `acc_${randomBytes(8).toString('hex')}`;
      state.roles.set(userId, role);
      state.invitations.set(token, { userId, email, name, role, usedAt: null });
      return { token, userId };
    },
    async close() {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
      await db.destroy();
      await pg.close();
    },
  };
}
