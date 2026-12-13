import { createHmac } from 'node:crypto';

import { betterAuth } from 'better-auth';
import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import type { Session, User } from 'better-auth/types';
import type { Kysely } from 'kysely';

import { ZelkovaError } from '../../contracts/index.js';
import type { AccountId } from '../../contracts/index.js';

import { normalizeEmail } from '../accounts.js';
import type { IdentityDeps } from '../deps.js';
import { CONSENT_PERMISSIONS_FIELD, dropConsent } from '../grants.js';
import type { ConsentGrants } from '../grants.js';
import { completeInvitation, findOpenInvitation } from '../invitations.js';
import { PASSWORD_MAX_LENGTH } from '../settings.js';
import type { SignInAttempt, SignInLimit } from '../sign-in-limit.js';
import { authIdGenerator } from './ids.js';
import { createAccessTokenCheck } from './access-token.js';
import { checkFactor, factorPlugins, factorRuleApplies, needsFactor, startEnrollment } from './factors.js';
import type { TwoFactorApi } from './factors.js';
import { OAUTH_DISABLED_PATHS, apiResource, oauthPlugins } from './oauth.js';
import type { AuthEngine, ClientMetadataFetch } from './port.js';

/** Better Auth serves the paths under this base path. */
export const AUTH_BASE_PATH = '/auth';

/**
 * The paths under `/auth` that identity serves, with their methods. The handler
 * refuses each other path of Better Auth with 404, so no endpoint of Better Auth can
 * change an account outside the rules of identity. A later milestone adds a path when
 * it builds the feature behind it.
 */
const SERVED: readonly { pattern: RegExp; methods: readonly string[] }[] = [
  { pattern: /^\/sign-in\/email$/, methods: ['POST'] },
  { pattern: /^\/sign-out$/, methods: ['POST'] },
  { pattern: /^\/get-session$/, methods: ['GET'] },
  { pattern: /^\/invite\/[A-Za-z0-9_-]+$/, methods: ['GET', 'POST'] },
  // The OAuth authorization server of milestone 3.
  { pattern: /^\/oauth2\/authorize$/, methods: ['GET'] },
  { pattern: /^\/oauth2\/consent$/, methods: ['POST'] },
  { pattern: /^\/oauth2\/token$/, methods: ['POST'] },
  { pattern: /^\/oauth2\/revoke$/, methods: ['POST'] },
  { pattern: /^\/oauth2\/public-client$/, methods: ['GET'] },
  { pattern: /^\/jwks$/, methods: ['GET'] },
  // The error page of Better Auth. An authorization request with a bad client or
  // redirect URI goes there, and never to the client.
  { pattern: /^\/error$/, methods: ['GET'] },
  // The passkeys and the two-factor sign-in of milestone 5. Zelkova sends no email, so
  // the email codes of the `twoFactor` plugin are not served.
  { pattern: /^\/passkey\/(generate-register-options|generate-authenticate-options|list-user-passkeys)$/, methods: ['GET'] },
  { pattern: /^\/passkey\/(verify-registration|verify-authentication|delete-passkey)$/, methods: ['POST'] },
  { pattern: /^\/two-factor\/(enable|disable|verify-totp|verify-backup-code|generate-backup-codes)$/, methods: ['POST'] },
  // The TOTP enrollment of an owner or an administrator with no factor.
  { pattern: /^\/enroll\/totp(\/verify)?$/, methods: ['POST'] },
];

/**
 * The paths of the `twoFactor` plugin that check the password of a signed-in person.
 * Each wrong password counts in the limit of failed sign-ins for the email of the
 * session, and the limit refuses these paths too. `/enroll/totp` calls
 * `/two-factor/enable`, so the rule applies to it as well.
 */
const PASSWORD_PATHS: ReadonlySet<string> = new Set(['/two-factor/enable', '/two-factor/disable', '/two-factor/generate-backup-codes']);

/**
 * The metadata documents of the OAuth server, outside `/auth`. The authorization
 * server metadata is at the RFC 8414 path for the issuer `<publicUrl>/auth`.
 */
export const WELL_KNOWN_PATHS: readonly string[] = [
  '/.well-known/oauth-authorization-server/auth',
  '/.well-known/oauth-protected-resource/mcp',
];

export interface BetterAuthEngineOptions {
  deps: IdentityDeps;
  /** The value of the stored secret `identity.auth-secret`. */
  secret: string;
  signInLimit: SignInLimit;
  /** The consent decision: the check of the ticked permissions, and the write of the grant. */
  consent: ConsentGrants;
  /** The fetch transport of the Client ID Metadata Documents. The default accepts only a public HTTPS client ID. */
  clientMetadataFetch?: ClientMetadataFetch | undefined;
  /** Runs after Better Auth writes a new signing key. */
  onKeyCreated?: (() => void) | undefined;
  /** Resolves true if the account may create an OAuth client: an administrator with `zelkova:accounts`. */
  clientPrivileges?: ((accountId: string) => Promise<boolean>) | undefined;
  /** The endpoints of the `twoFactor` plugin, for the enrollment endpoints. `createBetterAuthEngine` gives them. */
  twoFactorApi?: (() => TwoFactorApi) | undefined;
}

/** The server-only endpoint of `@better-auth/oauth-provider` that creates a client. The plugin list has no static type. */
type AdminCreateClient = (input: { headers: Headers; body: Record<string, unknown> }) => Promise<{
  client_id: string;
  client_secret?: string;
}>;

/**
 * The options of Better Auth that SPECS.md requires: no public sign-up, no cookie
 * cache, IDs from Zelkova's generator, the `auth_` tables, the session rules, and
 * the OAuth server without its client management endpoints.
 * `202611260210_identity_auth-tables` and `202612030250_identity_oauth-tables` hold
 * the schema that the generator of Better Auth produces for these options.
 */
export function betterAuthOptions(options: BetterAuthEngineOptions): BetterAuthOptions {
  const { deps, secret } = options;
  const { settings } = deps;
  return {
    appName: 'Zelkova',
    baseURL: settings.publicUrl,
    basePath: AUTH_BASE_PATH,
    secret,
    plugins: [
      ...oauthPlugins({
        settings,
        clientMetadataFetch: options.clientMetadataFetch,
        onKeyCreated: options.onKeyCreated,
        clientPrivileges: options.clientPrivileges,
      }),
      ...factorPlugins({
        deps,
        sessionOf: (ctx) => clockSession(ctx, deps),
        toApiError,
        twoFactorApi: () => {
          if (options.twoFactorApi === undefined) throw new ZelkovaError('internal', 'The engine has no twoFactor endpoints.');
          return options.twoFactorApi();
        },
      }),
      zelkovaPlugin(options),
    ],
    disabledPaths: [...OAUTH_DISABLED_PATHS],
    // Better Auth gets the Kysely instance of the system store. The `db` type of
    // Better Auth takes any schema.
    database: { db: deps.store.db as unknown as Kysely<never>, type: 'postgres' },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: settings.passwordMinLength,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
    },
    user: {
      modelName: 'auth_users',
      fields: { emailVerified: 'email_verified', createdAt: 'created_at', updatedAt: 'updated_at' },
    },
    session: {
      modelName: 'auth_sessions',
      fields: {
        expiresAt: 'expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        userId: 'user_id',
      },
      expiresIn: Math.floor(settings.sessionLifetimeMs / 1_000),
      updateAge: Math.floor(settings.sessionExtendAfterMs / 1_000),
      // Each request reads the session row, so a suspension applies at once.
      cookieCache: { enabled: false },
    },
    account: {
      modelName: 'auth_credentials',
      fields: {
        accountId: 'account_id',
        providerId: 'provider_id',
        userId: 'user_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      accountLinking: { enabled: false },
    },
    verification: {
      modelName: 'auth_verifications',
      fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' },
    },
    advanced: {
      useSecureCookies: true,
      defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: 'lax' },
      database: { generateId: authIdGenerator(deps.clock) },
    },
    databaseHooks: {
      session: {
        create: {
          // Better Auth reads the system time for a new session. This hook moves the
          // three times to the Clock and keeps the lifetime that Better Auth chose.
          // A suspended account gets no new session, so a sign-in after the suspension fails.
          // An owner or an administrator gets a session only on a path that proves a factor.
          before: async (session, ctx) => {
            const account = await deps.store.db
              .selectFrom('accounts')
              .select(['status', 'system_role'])
              .where('id', '=', session.userId)
              .executeTakeFirst();
            if (account?.status === 'suspended') throw toApiError(suspendedError());
            if (factorRuleApplies(deps, account?.system_role)) await checkFactor(deps, ctx, session.userId);
            return { data: { ...session, ...clockTimes(session, deps.clock.now()) } };
          },
        },
      },
    },
    // The rate limit of Better Auth counts each request for one IP address in memory.
    // Identity applies the rule of SPECS.md instead: failed sign-ins for one email.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    logger: { level: 'error' },
  };
}

/**
 * Better Auth with the options above. The function waits for the start of the
 * plugins. The OAuth server then has its two protected resources in
 * `auth_oauth_resources` before the first request.
 */
export async function createBetterAuthEngine(options: BetterAuthEngineOptions): Promise<AuthEngine> {
  const accessTokens = createAccessTokenCheck(options.deps);
  // A key that this instance writes works at once, without the reload interval.
  const onKeyCreated = (): void => {
    accessTokens.keysChanged();
    options.onKeyCreated?.();
  };
  // The enrollment endpoints call two endpoints of the `twoFactor` plugin of this instance.
  const twoFactorApi = (): TwoFactorApi => auth.api as unknown as TwoFactorApi;
  const auth = betterAuth(betterAuthOptions({ ...options, onKeyCreated, twoFactorApi }));
  await auth.$context;
  return {
    async handler(request) {
      const url = new URL(request.url);
      const path = url.pathname.startsWith(`${AUTH_BASE_PATH}/`) ? url.pathname.slice(AUTH_BASE_PATH.length) : null;
      const served =
        (path !== null && SERVED.some((s) => s.pattern.test(path) && s.methods.includes(request.method))) ||
        (WELL_KNOWN_PATHS.includes(url.pathname) && request.method === 'GET');
      if (!served) {
        return Response.json({ code: 'not_found', message: 'Not found.' }, { status: 404 });
      }
      return withoutSessionToken(await auth.handler(request));
    },

    async sessionAccount(headers) {
      // The hook on `/get-session` puts a new session cookie on the response headers
      // when it extends the session. `returnHeaders` gives those headers to the caller.
      const result = await auth.api.getSession({ headers, query: { disableCookieCache: true }, returnHeaders: true });
      if (result.response === null) return null;
      return { accountId: result.response.user.id as AccountId, setCookies: result.headers?.getSetCookie() ?? [] };
    },

    verifyAccessToken: (token, audience) => accessTokens.verify(token, audience),

    async createServiceClient(actorId, name) {
      // `adminCreateOAuthClient` reads the administrator from a session cookie, and it
      // serves no HTTP route (decision 0004). So the engine starts a session for the
      // administrator, signs its cookie as Better Auth does, and deletes the session after
      // the call. The cookie leaves no process.
      const context = await auth.$context;
      const session = await context.internalAdapter.createSession(actorId, false);
      try {
        const signature = createHmac('sha256', context.secret).update(session.token).digest('base64');
        const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
        const create = (auth.api as unknown as { adminCreateOAuthClient: AdminCreateClient }).adminCreateOAuthClient;
        const created = await create({
          headers: new Headers({ cookie }),
          body: {
            client_name: name,
            grant_types: ['client_credentials'],
            response_types: [],
            token_endpoint_auth_method: 'client_secret_basic',
            client_credentials_scopes: ['zelkova'],
            resources: [apiResource(options.deps.settings.publicUrl)],
          },
        });
        if (typeof created.client_secret !== 'string') {
          throw new ZelkovaError('internal', 'Better Auth created a client without a secret.');
        }
        return { clientId: created.client_id, clientSecret: created.client_secret };
      } finally {
        await context.internalAdapter.deleteSession(session.token);
      }
    },
  };
}

/**
 * The response without the session token in its body. Better Auth puts the token in
 * the body of `sign-in/email` (`token`) and of `get-session` (`session.token`). Page
 * scripts can read a body, so only the `HttpOnly` cookie carries the token.
 */
async function withoutSessionToken(response: Response): Promise<Response> {
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) return response;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const headers = new Headers(response.headers);
  const init = { status: response.status, statusText: response.statusText, headers };
  if (!isRecord(body) || (!('token' in body) && !(isRecord(body.session) && 'token' in body.session))) {
    return new Response(text, init);
  }
  const clean: Record<string, unknown> = { ...body };
  delete clean.token;
  if (isRecord(body.session)) {
    const session = { ...body.session };
    delete session.token;
    clean.session = session;
  }
  headers.delete('content-length');
  return new Response(JSON.stringify(clean), init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Turns a `ZelkovaError` into the error of Better Auth, so the handler answers with its status. */
function toApiError(error: unknown): unknown {
  if (!(error instanceof ZelkovaError)) return error;
  const status = {
    invalid_input: 'BAD_REQUEST',
    not_found: 'NOT_FOUND',
    rate_limited: 'TOO_MANY_REQUESTS',
    permission_denied: 'FORBIDDEN',
  } as const;
  const mapped = status[error.code as keyof typeof status];
  if (mapped === undefined) return error;
  return new APIError(mapped, {
    code: error.code,
    message: error.message,
    ...(error.code === 'permission_denied' && error.details !== undefined ? { details: error.details } : {}),
  });
}

/** The error of SPECS.md for a suspended account. */
export function suspendedError(): ZelkovaError {
  return new ZelkovaError('permission_denied', 'The account is suspended.', { reason: 'suspended' });
}

/**
 * The plugin of identity: the invitation endpoints, the limit of failed sign-ins (also
 * for the password checks of `PASSWORD_PATHS`) and the client grant of each consent.
 *
 * - `GET /auth/invite/<token>` shows the invited person and the expiry time.
 * - `POST /auth/invite/<token>` with `{ password }` accepts the invitation and starts a
 *   session, or answers `{ enroll: true }` for an owner or an administrator.
 */
function zelkovaPlugin(options: BetterAuthEngineOptions): BetterAuthPlugin {
  const { deps, signInLimit, consent } = options;
  const { settings } = deps;

  const tokenOf = (params: unknown): string => {
    const token = (params as { token?: unknown } | undefined)?.token;
    return typeof token === 'string' ? token : '';
  };

  /**
   * The attempt that the before hook reserved, for the after hook of the same request.
   * Better Auth gives both hooks the same `ctx.context` object.
   */
  const attempts = new WeakMap<object, SignInAttempt>();

  /** Reserves a password check for the email, or refuses the request with `429 rate_limited`. */
  const reserveAttempt = async (ctx: HookContext, email: string, message: string): Promise<void> => {
    const attempt = await signInLimit.reserve(email);
    if (attempt === null) throw new APIError('TOO_MANY_REQUESTS', { code: 'rate_limited', message });
    attempts.set(ctx.context, attempt);
  };

  /**
   * Keeps the reservation as a failure, or releases it. If the endpoint stops with an
   * error that is not an `APIError`, this hook does not run, and the reservation stays
   * as a failure.
   */
  const endAttempt = async (ctx: HookContext, failed: boolean): Promise<void> => {
    const attempt = attempts.get(ctx.context);
    attempts.delete(ctx.context);
    if (attempt !== undefined && !failed) await attempt.release();
  };

  return {
    id: 'zelkova-identity',
    endpoints: {
      zelkovaInvitation: createAuthEndpoint('/invite/:token', { method: 'GET' }, async (ctx) => {
        try {
          const invitation = await findOpenInvitation(deps, tokenOf(ctx.params));
          return ctx.json({ email: invitation.email, displayName: invitation.displayName, expiresAt: invitation.expiresAt });
        } catch (error) {
          throw toApiError(error);
        }
      }),

      zelkovaAcceptInvitation: createAuthEndpoint('/invite/:token', { method: 'POST' }, async (ctx) => {
        try {
          const invitation = await findOpenInvitation(deps, tokenOf(ctx.params));
          const password = (ctx.body as { password?: unknown } | undefined)?.password;
          if (typeof password !== 'string' || password.length < settings.passwordMinLength || password.length > PASSWORD_MAX_LENGTH) {
            throw new ZelkovaError(
              'invalid_input',
              `The password must have ${settings.passwordMinLength} to ${PASSWORD_MAX_LENGTH} characters.`,
              { field: 'password', minLength: settings.passwordMinLength },
            );
          }
          const adapter = ctx.context.internalAdapter;
          const hash = await ctx.context.password.hash(password);

          // Step 3 of the invitation flow. If a request stopped after the user row, the
          // next request finds that row and finishes the job.
          let user = await adapter.findUserById(invitation.accountId);
          if (user === null) {
            user = await adapter.createUser({
              id: invitation.accountId,
              email: invitation.email,
              name: invitation.displayName,
              emailVerified: true,
            }, { method: 'invitation' });
          }
          const credential = (await adapter.findAccounts(user.id)).find((a) => a.providerId === 'credential');
          if (credential === undefined) {
            await adapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: hash });
          } else {
            await adapter.updatePassword(user.id, hash);
          }
          await completeInvitation(deps, invitation);

          // Step 4: a session starts. Under `identity.requireMfaForAdmins`, an owner or an
          // administrator gets the enrollment cookie and no session. The acceptance of an
          // active account deleted each factor, so the account has none.
          if (await needsFactor(deps, user.id)) {
            await startEnrollment(deps, ctx, user.id);
            return ctx.json({ enroll: true });
          }
          const session = await adapter.createSession(user.id, false);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ accountId: invitation.accountId });
        } catch (error) {
          throw toApiError(error);
        }
      }),
    },

    hooks: {
      before: [
        {
          // Better Auth's `get-session` reads the system time for the expiry and the
          // extension. This hook does both with the Clock. For a valid session it
          // returns the answer, so the endpoint of Better Auth does not run. Without a
          // valid session it lets the endpoint run, and the endpoint finds no row.
          matcher: (ctx) => ctx.path === '/get-session',
          handler: createAuthMiddleware(async (ctx) => {
            const found = await clockSession(ctx, deps);
            return found === null ? undefined : ctx.json(found);
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/sign-in/email',
          handler: createAuthMiddleware(async (ctx) => {
            const email = emailOf(ctx.body);
            if (email === null) return;
            await reserveAttempt(ctx, email, 'Too many failed sign-ins for this email. Try again later.');
          }),
        },
        {
          // A person with a stolen session must not guess the password without a limit.
          // Without a session, the endpoint of Better Auth refuses the request.
          matcher: (ctx) => PASSWORD_PATHS.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const found = await clockSession(ctx, deps);
            if (found === null) return;
            await reserveAttempt(ctx, normalizeEmail(found.user.email), 'Too many wrong passwords for this account. Try again later.');
          }),
        },
        {
          // An accepted consent must carry the ticked permissions, and each one must be a
          // permission that the account can give. Better Auth then stores no consent for
          // a wrong list. Without a session, the endpoint of Better Auth refuses the request.
          matcher: (ctx) => ctx.path === '/oauth2/consent',
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as Record<string, unknown> | undefined;
            if (body?.accept !== true) return;
            const found = await clockSession(ctx, deps);
            if (found === null) return;
            try {
              await consent.check(found.user.id as AccountId, body[CONSENT_PERMISSIONS_FIELD]);
            } catch (error) {
              throw toApiError(error);
            }
          }),
        },
      ],
      after: [
        {
          // A `401` is a failed sign-in, so its reservation stays as the failure.
          matcher: (ctx) => ctx.path === '/sign-in/email',
          handler: createAuthMiddleware(async (ctx) => {
            const returned: unknown = ctx.context.returned;
            await endAttempt(ctx, isAPIError(returned) && returned.statusCode === 401);
          }),
        },
        {
          matcher: (ctx) => PASSWORD_PATHS.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const returned: unknown = ctx.context.returned;
            await endAttempt(ctx, isAPIError(returned) && returned.body?.code === 'INVALID_PASSWORD');
          }),
        },
        {
          // A consent with `accept: true` that gave a code writes the grant in the same
          // request. If the write fails, the hook removes the consent of Better Auth. The
          // client then has a code but no grant, and the next authorization shows the
          // consent page again.
          matcher: (ctx) => ctx.path === '/oauth2/consent',
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as Record<string, unknown> | undefined;
            if (body?.accept !== true) return;
            const returned: unknown = ctx.context.returned;
            const url = isRecord(returned) && typeof returned.url === 'string' ? returned.url : null;
            if (url === null || !hasCode(url)) return;
            const accountId = ctx.context.session?.user.id as AccountId | undefined;
            const clientId = new URLSearchParams(typeof body.oauth_query === 'string' ? body.oauth_query : '').get('client_id');
            if (accountId === undefined || clientId === null) return;
            try {
              await consent.record(accountId, clientId, body[CONSENT_PERMISSIONS_FIELD]);
            } catch (error) {
              await dropConsent(deps, accountId, clientId);
              throw toApiError(error);
            }
          }),
        },
      ],
    },
  };
}

/** The context that a hook of Better Auth gets. */
type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * The times of a new session row, from the Clock. The lifetime stays the one that
 * Better Auth chose: `identity.session.lifetime`, or 1 day without "remember me".
 */
function clockTimes(
  session: { createdAt: Date; expiresAt: Date },
  now: Date,
): { createdAt: Date; updatedAt: Date; expiresAt: Date } {
  // Better Auth calls the system time once for each field, so the two values can
  // differ by some milliseconds. Each lifetime is a whole number of seconds.
  const lifetimeMs = Math.round((session.expiresAt.getTime() - session.createdAt.getTime()) / 1_000) * 1_000;
  return { createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + lifetimeMs) };
}

/**
 * The session of the signed session cookie, with the expiry and the extension of
 * SPECS.md from the Clock. It deletes an expired session row. It extends a session
 * when the use comes more than `identity.session.extendAfter` after the last
 * extension, and it then sets a new session cookie.
 */
async function clockSession(ctx: HookContext, deps: IdentityDeps): Promise<{ session: Session; user: User } | null> {
  const { authCookies, internalAdapter, secret } = ctx.context;
  const token = await ctx.getSignedCookie(authCookies.sessionToken.name, secret);
  // The value is null without a cookie, and false with a bad signature.
  if (typeof token !== 'string' || token === '') return null;
  const found = await internalAdapter.findSession(token);
  if (found === null) return null;

  const now = deps.clock.now().getTime();
  if (found.session.expiresAt.getTime() <= now) {
    await internalAdapter.deleteSession(token);
    return null;
  }
  // Better Auth does not extend a session without "remember me". Identity keeps that rule.
  const dontRemember = await ctx.getSignedCookie(authCookies.dontRememberToken.name, secret);
  const { sessionLifetimeMs, sessionExtendAfterMs } = deps.settings;
  const lastExtension = found.session.expiresAt.getTime() - sessionLifetimeMs;
  if (Boolean(dontRemember) || now - lastExtension <= sessionExtendAfterMs) return found;

  const updated: Session | null = await internalAdapter.updateSession(token, {
    expiresAt: new Date(now + sessionLifetimeMs),
    updatedAt: new Date(now),
  });
  // The row is gone if a sign-out deleted it at the same time.
  if (updated === null) return null;
  const session = { ...found.session, ...updated };
  await setSessionCookie(ctx, { session, user: found.user }, false, { maxAge: Math.floor(sessionLifetimeMs / 1_000) });
  return { session, user: found.user };
}

/** Tells if a redirect URL carries an authorization code. */
function hasCode(url: string): boolean {
  try {
    return new URL(url, 'http://localhost').searchParams.has('code');
  } catch {
    return false;
  }
}

function emailOf(body: unknown): string | null {
  const email = (body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' && email.trim() !== '' ? normalizeEmail(email) : null;
}
