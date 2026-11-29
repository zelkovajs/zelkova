import { ZelkovaError, createIdGenerator, systemClock } from '../contracts/index.js';
import type { Caller, Clock, IdGenerator } from '../contracts/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import { createAccountReader, createOwner, createRoleReader } from './accounts.js';
import type { IdentityDeps } from './deps.js';
import { createBetterAuthEngine } from './engine/better-auth.js';
import { AUTH_SECRET, identityContribution } from './migrations.js';
import { resolveIdentitySettings } from './settings.js';
import type { IdentitySettingsInput } from './settings.js';
import { createSignInLimit } from './sign-in-limit.js';
import type { IdentityModule } from './types.js';

export interface IdentityOptions {
  /** The system store. `zelkova migrate` has created `identity.auth-secret` in it. */
  store: Pick<SystemStore, 'db' | 'transaction' | 'secrets'>;
  /** The logger, for the admin entries of identity. */
  logger: Pick<Logger, 'writeInTx'>;
  /** The `identity` settings, with `server.publicUrl`. */
  settings: IdentitySettingsInput;
  clock?: Clock;
  ids?: IdGenerator;
}

/**
 * Starts identity. It reads `identity.auth-secret` and gives it to Better Auth.
 * @throws {ZelkovaError} `not_found` if the secret does not exist. Run `zelkova migrate` first.
 */
export async function createIdentity(options: IdentityOptions): Promise<IdentityModule> {
  const clock = options.clock ?? systemClock;
  const deps: IdentityDeps = {
    store: options.store,
    logger: options.logger,
    clock,
    ids: options.ids ?? createIdGenerator(clock),
    settings: resolveIdentitySettings(options.settings),
  };
  const secret = await options.store.secrets.use(AUTH_SECRET);
  const engine = createBetterAuthEngine({ deps, secret, signInLimit: createSignInLimit(deps) });

  return {
    authenticate: {
      async session(headers, responseHeaders): Promise<Caller | null> {
        const found = await engine.sessionAccount(headers);
        if (found === null) return null;
        const { accountId } = found;
        const account = await deps.store.db
          .selectFrom('accounts')
          .select(['kind', 'status'])
          .where('id', '=', accountId)
          .executeTakeFirst();
        if (account === undefined || account.status === 'invited') {
          throw new ZelkovaError('unauthenticated', 'The session has no active account.', { reason: 'not_active' });
        }
        if (account.status === 'suspended') {
          throw new ZelkovaError('permission_denied', 'The account is suspended.', { reason: 'suspended' });
        }
        // If the engine extended the session, the response carries the new cookie.
        for (const cookie of found.setCookies) responseHeaders?.append('set-cookie', cookie);
        return { accountId, accountKind: account.kind, via: { kind: 'session' } };
      },
    },
    roles: createRoleReader(deps),
    accounts: createAccountReader(deps),
    createOwner: (input) => createOwner(deps, input),
    httpHandler: (request) => engine.handler(request),
    store: identityContribution,
  };
}
