import { createHmac, randomBytes } from 'node:crypto';

import { passkey } from '@better-auth/passkey';
import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { expireCookie, setSessionCookie } from 'better-auth/cookies';
import { twoFactor } from 'better-auth/plugins';
import type { Session, User } from 'better-auth/types';

import { MIGRATE_ACTOR } from '../../contracts/index.js';
import type { AccountId, SystemRole } from '../../contracts/index.js';

import type { IdentityDeps } from '../deps.js';
import { completeInvitation, findOpenInvitation, reopenInvitation } from '../invitations.js';
import type { OpenInvitation } from '../invitations.js';
import { snakeCase } from './oauth.js';

/** A signed-in person adds a passkey only with a session younger than this (SPECS.md, Identity, part 4). */
export const FRESH_SESSION_MS = 10 * 60 * 1_000;

/** The `context` of a passkey registration for the invitation with this token. */
const INVITE_CONTEXT = 'invite:';

/** The `context` of a passkey registration at `/enroll`, with the enrollment cookie. */
const ENROLL_CONTEXT = 'enroll';

/** An enrollment cookie stays valid for this time (SPECS.md, Identity, part 4). */
export const ENROLLMENT_MS = 10 * 60 * 1_000;

/** The name of the enrollment cookie. Better Auth adds its prefix. */
const ENROLL_COOKIE = 'enroll';

/** The prefix of the identifier of the verification row of an enrollment. */
const ENROLL_PREFIX = 'enroll-';

/**
 * The invitation that `acceptWithPasskey` accepted, for the after hook of the same
 * request. Better Auth gives the endpoint and its hooks the same `ctx.context` object.
 */
const acceptedInvitations = new WeakMap<object, OpenInvitation>();

/**
 * The paths that prove a factor. Only these paths start a session for an owner or an
 * administrator under `identity.requireMfaForAdmins`.
 */
const FACTOR_PATHS: ReadonlySet<string> = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/passkey/verify-authentication',
  '/passkey/verify-registration',
  '/enroll/totp/verify',
  // Not a proof, but the endpoint needs a session that passed this rule. It replaces
  // that session after it removes TOTP, so a refusal here would hide a done removal.
  '/two-factor/disable',
]);

const columns = (...fields: string[]): Record<string, string> =>
  Object.fromEntries(fields.map((field) => [field, snakeCase(field)]));

/**
 * The tables of the two plugins. Each field gets its snake_case column, as for the
 * OAuth tables. `202612070320_identity_passkeys-two-factor` holds the schema that the
 * generator of Better Auth gives for these options (decision 0005).
 */
const PASSKEY_SCHEMA = {
  passkey: { modelName: 'auth_passkeys', fields: columns('publicKey', 'userId', 'credentialID', 'deviceType', 'backedUp', 'createdAt') },
};
const TWO_FACTOR_SCHEMA = {
  user: { fields: columns('twoFactorEnabled') },
  twoFactor: { modelName: 'auth_two_factors', fields: columns('backupCodes', 'userId', 'failedVerificationCount', 'lockedUntil') },
};

/** The arguments of the `afterVerification` hook of a passkey registration. */
type AfterVerification = Parameters<
  NonNullable<NonNullable<NonNullable<Parameters<typeof passkey>[0]>['registration']>['afterVerification']>
>[0];

/** The context that a hook of Better Auth gets. */
type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** The two endpoints of the `twoFactor` plugin that the enrollment endpoints call. */
export interface TwoFactorApi {
  enableTwoFactor(input: { headers: Headers; body: { password: string } }): Promise<{ totpURI: string; backupCodes: string[] }>;
  verifyTOTP(input: { headers: Headers; body: { code: string } }): Promise<unknown>;
}

export interface FactorPluginOptions {
  deps: IdentityDeps;
  /** The session of the session cookie, with the expiry of the Clock, or null. */
  sessionOf: (ctx: HookContext) => Promise<{ session: Session; user: User } | null>;
  /** Turns a `ZelkovaError` into the error of Better Auth. */
  toApiError: (error: unknown) => unknown;
  /** The endpoints of the `twoFactor` plugin. Better Auth exists only after the options, so this is a function. */
  twoFactorApi: () => TwoFactorApi;
}

/** A context of an endpoint or of a hook of Better Auth. */
type AnyContext = HookContext | GenericEndpointContext;

/** True if the factor rule applies to a system role: `identity.requireMfaForAdmins` is on, and the role is `owner` or `admin`. */
export function factorRuleApplies(deps: IdentityDeps, role: SystemRole | undefined): boolean {
  return deps.settings.requireMfaForAdmins && (role === 'owner' || role === 'admin');
}

/** True if the factor rule applies to the account. */
export async function needsFactor(deps: IdentityDeps, accountId: string): Promise<boolean> {
  if (!deps.settings.requireMfaForAdmins) return false;
  const row = await deps.store.db.selectFrom('accounts').select('system_role').where('id', '=', accountId).executeTakeFirst();
  return factorRuleApplies(deps, row?.system_role);
}

/** The factors of an account: the count of its passkeys, and TOTP after its first code. */
async function factorsOf(deps: IdentityDeps, accountId: string): Promise<{ passkeys: number; totp: boolean }> {
  const passkeys = await deps.store.db
    .selectFrom('auth_passkeys')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('user_id', '=', accountId)
    .executeTakeFirst();
  const user = await deps.store.db.selectFrom('auth_users').select('two_factor_enabled').where('id', '=', accountId).executeTakeFirst();
  return { passkeys: Number(passkeys?.count ?? 0), totp: user?.two_factor_enabled === true };
}

/**
 * The startup step of the factor rule (SPECS.md, Identity, "The factor rule for
 * administrators"). With `identity.requireMfaForAdmins` on, it ends each session of an
 * owner or an administrator with no factor. Such a session started before the rule
 * applied. The person signs in again and enrolls at `/enroll`.
 *
 * One transaction deletes the rows and writes one `account.end-sessions` admin entry for
 * each account. Two instances can run the step at the same time: PostgreSQL deletes
 * each row in one transaction only, so no session is in two entries. The step never
 * ends a session that the rule allows on a factor path. Such a session starts only after
 * the first factor commits, and the statement then does not select the account.
 *
 * Warning: the step can end a session of `asAccount`. That enrollment request then
 * fails, and the person sends it again with the same enrollment cookie.
 *
 * @returns the count of ended sessions.
 */
export async function endSessionsWithoutFactor(deps: IdentityDeps): Promise<number> {
  if (!deps.settings.requireMfaForAdmins) return 0;
  return deps.store.transaction(async (tx) => {
    const ended = await tx
      .deleteFrom('auth_sessions')
      .where('user_id', 'in', (eb) =>
        eb
          .selectFrom('accounts')
          .select('accounts.id')
          .where('accounts.system_role', 'in', ['owner', 'admin'])
          .where(({ exists, not, selectFrom }) =>
            not(exists(selectFrom('auth_passkeys').select('auth_passkeys.id').whereRef('auth_passkeys.user_id', '=', 'accounts.id'))),
          )
          .where(({ exists, not, selectFrom }) =>
            not(
              exists(
                selectFrom('auth_users')
                  .select('auth_users.id')
                  .whereRef('auth_users.id', '=', 'accounts.id')
                  .where('auth_users.two_factor_enabled', '=', true),
              ),
            ),
          ),
      )
      .returning('user_id')
      .execute();
    const counts = new Map<string, number>();
    for (const { user_id } of ended) counts.set(user_id, (counts.get(user_id) ?? 0) + 1);
    for (const [accountId, sessions] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
      // No account acts, as for `keys.rotate`, so the actor is `MIGRATE_ACTOR`.
      await deps.logger.writeInTx(tx, {
        kind: 'admin',
        accountId: MIGRATE_ACTOR,
        outcome: 'ok',
        meta: { action: 'account.end-sessions', target: accountId, reason: 'factor_required', sessions },
      });
    }
    return ended.length;
  });
}

/**
 * The factor rule of the `session.create.before` hook, for an owner or an administrator
 * under `identity.requireMfaForAdmins` (SPECS.md, Identity, part 4). A new session needs
 * a path that proves a factor. A password sign-in of an account with TOTP also passes:
 * the `twoFactor` plugin deletes that session in the same request and asks for the code.
 *
 * The hook lets through each session that the process creates outside an endpoint, and
 * each session of an enrollment endpoint. The enrollment endpoints check the enrollment
 * cookie themselves.
 *
 * @throws {APIError} `403 enrollment_required` with the enrollment cookie for an account
 *   with no factor. `403 passkey_required` with no cookie for an account with a factor.
 */
export async function checkFactor(deps: IdentityDeps, ctx: GenericEndpointContext | null | undefined, accountId: string): Promise<void> {
  // Outside an endpoint, the library gives `undefined`, not the `null` of its types.
  if (ctx == null || ctx.path.startsWith('/enroll/') || FACTOR_PATHS.has(ctx.path)) return;
  const factors = await factorsOf(deps, accountId);
  if (ctx.path === '/sign-in/email' && factors.totp) return;
  // Warning: only an account with no factor gets the enrollment cookie. With the cookie,
  // a person who knows only the password could enroll a new TOTP and get a session.
  if (factors.passkeys === 0 && !factors.totp) {
    await startEnrollment(deps, ctx, accountId);
    throw new APIError('FORBIDDEN', {
      code: 'enrollment_required',
      message: 'An administrator needs a passkey or an authenticator app. Add one at /enroll.',
    });
  }
  throw new APIError('FORBIDDEN', { code: 'passkey_required', message: 'An administrator signs in with a passkey.' });
}

/**
 * Sets the signed enrollment cookie. It names a verification row that holds the account
 * ID for 10 minutes on the Clock. Only an account with no factor gets it.
 */
export async function startEnrollment(deps: IdentityDeps, ctx: AnyContext, accountId: string): Promise<void> {
  const identifier = `${ENROLL_PREFIX}${randomBytes(20).toString('base64url')}`;
  await ctx.context.internalAdapter.createVerificationValue({
    identifier,
    value: accountId,
    expiresAt: new Date(deps.clock.now().getTime() + ENROLLMENT_MS),
  });
  const cookie = ctx.context.createAuthCookie(ENROLL_COOKIE, { maxAge: ENROLLMENT_MS / 1_000 });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
}

/**
 * The enrollment of the enrollment cookie. The account must still need a factor and have
 * none, so an old cookie stops at the first factor.
 * @throws {APIError} `401 enrollment_expired` for a missing, expired or refused cookie.
 */
async function enrollmentOf(deps: IdentityDeps, ctx: AnyContext): Promise<{ identifier: string; accountId: string }> {
  const expired = new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'The enrollment expired. Sign in again.' });
  const cookie = ctx.context.createAuthCookie(ENROLL_COOKIE);
  const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (typeof identifier !== 'string' || !identifier.startsWith(ENROLL_PREFIX)) throw expired;
  const row = await ctx.context.internalAdapter.findVerificationValue(identifier);
  if (row === null || row.expiresAt.getTime() <= deps.clock.now().getTime()) throw expired;
  const accountId = row.value;
  if (!(await needsFactor(deps, accountId))) throw expired;
  const factors = await factorsOf(deps, accountId);
  if (factors.passkeys > 0 || factors.totp) throw expired;
  return { identifier, accountId };
}

/** Ends an enrollment: the verification row goes, and the cookie expires. */
async function endEnrollment(ctx: AnyContext, identifier: string): Promise<void> {
  await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
  expireCookie(ctx as GenericEndpointContext, ctx.context.createAuthCookie(ENROLL_COOKIE));
}

/**
 * Calls an endpoint of the `twoFactor` plugin that needs a session, with a session that
 * only the process sees. The engine does the same for `adminCreateOAuthClient`. After the
 * call, the sessions of the account go. The factor rule gave the account no other session.
 */
async function asAccount<T>(ctx: AnyContext, accountId: string, call: (headers: Headers) => Promise<T>): Promise<T> {
  const { internalAdapter, secret, authCookies } = ctx.context;
  const session = await internalAdapter.createSession(accountId, false);
  try {
    const signature = createHmac('sha256', secret).update(session.token).digest('base64');
    return await call(new Headers({ cookie: `${authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}` }));
  } finally {
    // `verify-totp` replaces the session with a new one, so each session of the account goes.
    await internalAdapter.deleteUserSessions(accountId);
  }
}

/**
 * The passkey plugin, the `twoFactor` plugin and the rules of identity for them
 * (SPECS.md, Identity, parts 4 and 6, and decision 0005):
 *
 * - The RP ID is the host name of `server.publicUrl`, and the only allowed origin is
 *   its origin. So `server.allowedOrigins` gives no passkey access.
 * - An invitation accepts a passkey as its first credential, with no session.
 * - A signed-in person adds a passkey only with a session younger than 10 minutes.
 * - The TOTP step refuses `trustDevice`.
 * - Each added or removed factor, and each new set of backup codes, writes an admin entry.
 * - Under `identity.requireMfaForAdmins`, an owner or an administrator with no factor
 *   enrolls one with the enrollment cookie: a passkey with `context=enroll`, or TOTP at
 *   `/enroll/totp` and `/enroll/totp/verify`. Such a person cannot remove the last factor.
 */
export function factorPlugins(options: FactorPluginOptions): BetterAuthPlugin[] {
  const { deps } = options;
  const { hostname, origin } = new URL(deps.settings.publicUrl);
  return [
    passkey({
      rpID: hostname,
      origin,
      schema: PASSKEY_SCHEMA,
      registration: {
        // A signed-in person registers with the session, and the plugin then calls no
        // hook below. Without a session, only the token of an open invitation names
        // the person. This option also turns off the check of a fresh session, so the
        // hook `zelkova-factors` checks the age of the session itself.
        requireSession: false,
        resolveUser: ({ ctx, context }) => registrationUser(options, ctx, context),
        afterVerification: ({ ctx, user, context }) => acceptWithPasskey(options, ctx, user.id, context),
      },
    }),
    twoFactor({ schema: TWO_FACTOR_SCHEMA }),
    factorRulesPlugin(options),
  ];
}

function inviteToken(context: string | null | undefined): string | null {
  return typeof context === 'string' && context.startsWith(INVITE_CONTEXT) ? context.slice(INVITE_CONTEXT.length) : null;
}

/**
 * The person of a passkey registration without a session: the person of an open
 * invitation, or the person of the enrollment cookie.
 */
async function registrationUser(options: FactorPluginOptions, ctx: AnyContext, context: string | null | undefined) {
  if (context === ENROLL_CONTEXT) {
    const { accountId } = await enrollmentOf(options.deps, ctx);
    const user = await ctx.context.internalAdapter.findUserById(accountId);
    if (user === null) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'The enrollment expired. Sign in again.' });
    return { id: user.id, name: user.email, displayName: user.name };
  }
  const token = inviteToken(context);
  if (token === null) throw new APIError('UNAUTHORIZED', { code: 'unauthenticated', message: 'Sign in first.' });
  try {
    const invitation = await findOpenInvitation(options.deps, token);
    return { id: invitation.accountId, name: invitation.email, displayName: invitation.displayName };
  } catch (error) {
    throw options.toApiError(error);
  }
}

/**
 * Runs after the check of the attestation, before the plugin writes the passkey. For an
 * invitation it does step 3 of the invitation flow: the user row with the account ID,
 * then the transaction that marks the invitation used and the account active.
 *
 * Better Auth gets no transaction from the store, so the passkey write commits apart. If
 * the account has no passkey after the request, the after hook reopens the invitation (#528).
 */
async function acceptWithPasskey(
  options: FactorPluginOptions,
  ctx: AfterVerification['ctx'],
  userId: string,
  context: string | null | undefined,
): Promise<{ userId: string } | undefined> {
  // A registration of a signed-in person on My account has no context.
  if (context === null || context === undefined) return undefined;
  if (context === ENROLL_CONTEXT) {
    // The cookie must still name the person of the challenge. The plugin then writes the
    // passkey and starts the session on `/passkey/verify-registration`, a factor path.
    const enrollment = await enrollmentOf(options.deps, ctx);
    if (enrollment.accountId !== userId) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'The enrollment expired. Sign in again.' });
    await endEnrollment(ctx, enrollment.identifier);
    return { userId };
  }
  const token = inviteToken(context);
  if (token === null) throw new APIError('BAD_REQUEST', { code: 'invalid_input', message: 'The registration context is not valid.' });
  try {
    const invitation = await findOpenInvitation(options.deps, token);
    // With a session of a different account, the plugin registers for that account.
    if (invitation.accountId !== userId) {
      throw new APIError('NOT_FOUND', { code: 'not_found', message: 'The invitation does not exist or has expired. Ask for a new invitation.' });
    }
    const adapter = ctx.context.internalAdapter;
    if ((await adapter.findUserById(invitation.accountId)) === null) {
      await adapter.createUser(
        { id: invitation.accountId, email: invitation.email, name: invitation.displayName, emailVerified: true },
        { method: 'invitation' },
      );
    }
    await completeInvitation(options.deps, invitation);
    acceptedInvitations.set(ctx.context, invitation);
    return { userId: invitation.accountId };
  } catch (error) {
    throw options.toApiError(error);
  }
}

/** The account of a success response, or null for an error. */
function succeeded(ctx: HookContext): unknown {
  const returned: unknown = ctx.context.returned;
  return returned === undefined || returned === null || isAPIError(returned) || returned instanceof Error ? null : returned;
}

function fieldOf(value: unknown, field: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[field] : undefined;
}

/**
 * The admin entry of a factor change. Better Auth runs its own transactions, so the
 * entry goes into the transaction after the change (SPECS.md, Logger, part 2). No entry
 * holds a secret, a code or a public key.
 */
async function writeFactorEntry(deps: IdentityDeps, accountId: string, action: string, factor?: 'passkey' | 'totp'): Promise<void> {
  await deps.store.transaction((tx) =>
    deps.logger.writeInTx(tx, {
      kind: 'admin',
      accountId: accountId as AccountId,
      outcome: 'ok',
      meta: { action, target: accountId, ...(factor !== undefined ? { factor } : {}) },
    }),
  );
}

function factorRulesPlugin(options: FactorPluginOptions): BetterAuthPlugin {
  const { deps, sessionOf, twoFactorApi } = options;
  const sessionUserId = (ctx: HookContext): string | undefined => ctx.context.session?.user.id;

  return {
    id: 'zelkova-factors',
    endpoints: {
      // TOTP enrollment with the enrollment cookie and no session, step 1: the secret and
      // the backup codes. The `twoFactor` plugin checks the password.
      zelkovaEnrollTotp: createAuthEndpoint('/enroll/totp', { method: 'POST' }, async (ctx) => {
        const { accountId } = await enrollmentOf(deps, ctx);
        const password = fieldOf(ctx.body, 'password');
        const result = await asAccount(ctx, accountId, (headers) =>
          twoFactorApi().enableTwoFactor({ headers, body: { password: typeof password === 'string' ? password : '' } }),
        );
        return ctx.json({ totpURI: result.totpURI, backupCodes: result.backupCodes });
      }),

      // Step 2: the first code ends the enrollment and starts the session. With
      // `oauth_query`, the OAuth plugin then continues the authorization.
      zelkovaEnrollTotpVerify: createAuthEndpoint('/enroll/totp/verify', { method: 'POST' }, async (ctx) => {
        const { identifier, accountId } = await enrollmentOf(deps, ctx);
        const code = fieldOf(ctx.body, 'code');
        await asAccount(ctx, accountId, (headers) => twoFactorApi().verifyTOTP({ headers, body: { code: typeof code === 'string' ? code : '' } }));
        await endEnrollment(ctx, identifier);
        const user = await ctx.context.internalAdapter.findUserById(accountId);
        if (user === null) throw new APIError('UNAUTHORIZED', { code: 'enrollment_expired', message: 'The enrollment expired. Sign in again.' });
        const session = await ctx.context.internalAdapter.createSession(accountId, false);
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ accountId });
      }),
    },
    hooks: {
      before: [
        {
          // An owner or an administrator keeps one factor at least. The removal of the
          // last one would leave an account that cannot sign in.
          matcher: (ctx) => ctx.path === '/passkey/delete-passkey' || ctx.path === '/two-factor/disable',
          handler: createAuthMiddleware(async (ctx) => {
            const found = await sessionOf(ctx);
            if (found === null || !(await needsFactor(deps, found.user.id))) return;
            const factors = await factorsOf(deps, found.user.id);
            let last: boolean;
            if (ctx.path === '/two-factor/disable') {
              last = factors.totp && factors.passkeys === 0;
            } else {
              const id = fieldOf(ctx.body, 'id');
              const own =
                typeof id === 'string' &&
                (await deps.store.db
                  .selectFrom('auth_passkeys')
                  .select('id')
                  .where('id', '=', id)
                  .where('user_id', '=', found.user.id)
                  .executeTakeFirst()) !== undefined;
              last = own && factors.passkeys === 1 && !factors.totp;
            }
            if (last) {
              throw new APIError('CONFLICT', {
                code: 'conflict',
                message: 'An administrator needs a passkey or an authenticator app. Add a different one first.',
              });
            }
          }),
        },
        {
          // A stolen old session must not add a passkey. A registration with a context
          // names an invitation, and `acceptWithPasskey` checks it.
          matcher: (ctx) => ctx.path === '/passkey/generate-register-options',
          handler: createAuthMiddleware(async (ctx) => {
            const context = (ctx.query as { context?: unknown } | undefined)?.context;
            if (typeof context === 'string' && context !== '') return;
            const found = await sessionOf(ctx);
            if (found === null) return;
            if (deps.clock.now().getTime() - found.session.createdAt.getTime() >= FRESH_SESSION_MS) {
              throw new APIError('FORBIDDEN', {
                code: 'fresh_session_required',
                message: 'Sign in again to add a passkey.',
              });
            }
          }),
        },
        {
          // A trusted device skips TOTP for 30 days. SPECS.md refuses it.
          matcher: (ctx) => ctx.path === '/two-factor/verify-totp' || ctx.path === '/two-factor/verify-backup-code',
          handler: createAuthMiddleware(async (ctx) => {
            if (fieldOf(ctx.body, 'trustDevice') === true) {
              throw new APIError('BAD_REQUEST', { code: 'invalid_input', message: 'trustDevice is not allowed.' });
            }
          }),
        },
      ],
      after: [
        {
          // The response holds the new passkey row, also for the first passkey of an invitation.
          // If the request accepted an invitation and the passkey write failed, the account
          // has no passkey: the acceptance deleted the old ones. The hook then reopens the
          // invitation. It reads the table, not the response, because an earlier after hook
          // can replace a success with an error. The plugin turns each error of the write
          // into an `APIError`, so this hook runs.
          matcher: (ctx) => ctx.path === '/passkey/verify-registration',
          handler: createAuthMiddleware(async (ctx) => {
            const invitation = acceptedInvitations.get(ctx.context);
            acceptedInvitations.delete(ctx.context);
            if (invitation !== undefined && (await factorsOf(deps, invitation.accountId)).passkeys === 0) {
              await reopenInvitation(deps, invitation);
            }
            const userId = fieldOf(succeeded(ctx), 'userId');
            if (typeof userId === 'string') await writeFactorEntry(deps, userId, 'factor.add', 'passkey');
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/passkey/delete-passkey',
          handler: createAuthMiddleware(async (ctx) => {
            const userId = sessionUserId(ctx);
            if (succeeded(ctx) !== null && userId !== undefined) await writeFactorEntry(deps, userId, 'factor.remove', 'passkey');
          }),
        },
        {
          // The first right code with a session ends the TOTP enrollment. The response
          // holds the user as the request found it: `twoFactorEnabled` is false only then.
          // A TOTP step of a sign-in has a user with TOTP already.
          matcher: (ctx) => ctx.path === '/two-factor/verify-totp',
          handler: createAuthMiddleware(async (ctx) => {
            const user = fieldOf(succeeded(ctx), 'user');
            const userId = fieldOf(user, 'id');
            if (typeof userId === 'string' && fieldOf(user, 'twoFactorEnabled') === false) {
              await writeFactorEntry(deps, userId, 'factor.add', 'totp');
            }
          }),
        },
        {
          // An unverified TOTP row is not a factor, so its removal writes no entry.
          matcher: (ctx) => ctx.path === '/two-factor/disable',
          handler: createAuthMiddleware(async (ctx) => {
            const user = ctx.context.session?.user as (User & { twoFactorEnabled?: boolean }) | undefined;
            if (succeeded(ctx) !== null && user?.twoFactorEnabled === true) await writeFactorEntry(deps, user.id, 'factor.remove', 'totp');
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/two-factor/generate-backup-codes',
          handler: createAuthMiddleware(async (ctx) => {
            const userId = sessionUserId(ctx);
            if (succeeded(ctx) !== null && userId !== undefined) await writeFactorEntry(deps, userId, 'factor.renew-backup-codes');
          }),
        },
      ],
    },
  };
}
