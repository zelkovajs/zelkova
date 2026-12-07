import { passkey } from '@better-auth/passkey';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins';
import type { Session, User } from 'better-auth/types';

import type { AccountId } from '../../contracts/index.js';

import type { IdentityDeps } from '../deps.js';
import { completeInvitation, findOpenInvitation } from '../invitations.js';
import { snakeCase } from './oauth.js';

/** A signed-in person adds a passkey only with a session younger than this (SPECS.md, Identity, part 4). */
export const FRESH_SESSION_MS = 10 * 60 * 1_000;

/** The `context` of a passkey registration for the invitation with this token. */
const INVITE_CONTEXT = 'invite:';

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

export interface FactorPluginOptions {
  deps: IdentityDeps;
  /** The session of the session cookie, with the expiry of the Clock, or null. */
  sessionOf: (ctx: HookContext) => Promise<{ session: Session; user: User } | null>;
  /** Turns a `ZelkovaError` into the error of Better Auth. */
  toApiError: (error: unknown) => unknown;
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
        resolveUser: ({ context }) => invitedUser(options, context),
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

/** The person of a passkey registration without a session: the person of an open invitation. */
async function invitedUser(options: FactorPluginOptions, context: string | null | undefined) {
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
 */
async function acceptWithPasskey(
  options: FactorPluginOptions,
  ctx: AfterVerification['ctx'],
  userId: string,
  context: string | null | undefined,
): Promise<{ userId: string } | undefined> {
  // A registration of a signed-in person on My account has no context.
  if (context === null || context === undefined) return undefined;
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
  const { deps, sessionOf } = options;
  const sessionUserId = (ctx: HookContext): string | undefined => ctx.context.session?.user.id;

  return {
    id: 'zelkova-factors',
    hooks: {
      before: [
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
          matcher: (ctx) => ctx.path === '/passkey/verify-registration',
          handler: createAuthMiddleware(async (ctx) => {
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
