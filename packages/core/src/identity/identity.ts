import { ACCOUNTS_PERMISSION, ZelkovaError, createIdGenerator, systemClock } from '../contracts/index.js';
import type { AccountId, Caller, Clock, IdGenerator } from '../contracts/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import { createAccountReader, createOwner, createRoleReader, resetFactors } from './accounts.js';
import { createAdapterAdmin, createAdapterAuth } from './adapters.js';
import { createIdentityAdmin } from './admin.js';
import { createBearer } from './bearer.js';
import type { IdentityDeps } from './deps.js';
import { createBetterAuthEngine, suspendedError } from './engine/better-auth.js';
import { endSessionsWithoutFactor } from './engine/factors.js';
import { createGrants } from './grants.js';
import { createLinks } from './links.js';
import { createServiceAdmin } from './service-accounts.js';
import type { ClientMetadataFetch } from './engine/port.js';
import { AUTH_SECRET, identityContributionFor } from './migrations.js';
import { resolveIdentitySettings } from './settings.js';
import type { IdentitySettingsInput } from './settings.js';
import { createSignInLimit } from './sign-in-limit.js';
import type { AdminContext } from './admin.js';
import type { AdminAccess, IdentityModule } from './types.js';

export interface IdentityOptions {
  /** The system store. `zelkova migrate` has created `identity.auth-secret` in it. */
  store: Pick<SystemStore, 'db' | 'transaction' | 'secrets' | 'internalKeys'>;
  /** The logger, for the admin entries of identity. */
  logger: Pick<Logger, 'writeInTx'>;
  /** The `identity` settings, with `server.publicUrl`. */
  settings: IdentitySettingsInput;
  clock?: Clock;
  ids?: IdGenerator;
  /**
   * The fetch transport of the Client ID Metadata Documents of OAuth clients. The
   * default accepts only a public HTTPS client ID. A test gives a transport that
   * answers a client ID on a `.test` host in process.
   */
  clientMetadataFetch?: ClientMetadataFetch;
}

/**
 * Starts identity. It reads the internal key `identity.auth-secret` and gives it to Better Auth.
 * @throws {ZelkovaError} `not_found` if the key does not exist. Run `zelkova migrate` first.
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
  const secret = await options.store.internalKeys.use(AUTH_SECRET);
  let access: AdminAccess | null = null;
  const accessOf = (): AdminAccess => {
    if (access === null) throw new ZelkovaError('internal', 'Identity has no access management. Call attachAccess first.');
    return access;
  };
  const { grants, consent } = createGrants({ deps, access: accessOf });
  const engine = await createBetterAuthEngine({
    deps,
    secret,
    signInLimit: createSignInLimit(deps),
    consent,
    clientMetadataFetch: options.clientMetadataFetch,
    // Decision 0004: only an administrator with `zelkova:accounts` creates an OAuth client.
    async clientPrivileges(accountId) {
      const access = accessOf();
      const caller: Caller = { accountId: accountId as AccountId, accountKind: 'person', via: { kind: 'session' } };
      const permissions = await access.scope(() => access.effectivePermissions(caller));
      return permissions.has(ACCOUNTS_PERMISSION);
    },
  });
  const suspendedListeners: ((accountId: AccountId) => void)[] = [];
  const adminContext: AdminContext = {
    deps,
    access: accessOf,
    suspended(accountId) {
      for (const listener of suspendedListeners) {
        // The suspension has committed. A listener that throws cannot change it.
        try {
          listener(accountId);
        } catch {
          // The listener owns its own errors.
        }
      }
    },
  };
  const admin = {
    ...createIdentityAdmin(adminContext),
    ...createAdapterAdmin(adminContext),
    ...createServiceAdmin(adminContext, engine),
  };

  const { adapter, adapterOnly, localAdapterCredential } = createAdapterAuth(deps);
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
          throw suspendedError();
        }
        // If the engine extended the session, the response carries the new cookie.
        for (const cookie of found.setCookies) responseHeaders?.append('set-cookie', cookie);
        return { accountId, accountKind: account.kind, via: { kind: 'session' } };
      },
      bearer: createBearer(deps, engine),
      adapter,
      adapterOnly,
    },
    roles: createRoleReader(deps),
    accounts: createAccountReader(deps),
    links: createLinks({ deps, access: accessOf, secret: (name) => options.store.secrets.use(name) }),
    grants,
    admin,
    on(_event, listener) {
      suspendedListeners.push(listener);
    },
    attachAccess(next) {
      access = next;
    },
    createOwner: (input) => createOwner(deps, input),
    resetFactors: (email) => resetFactors(deps, email),
    endSessionsWithoutFactor: () => endSessionsWithoutFactor(deps),
    httpHandler: (request) => engine.handler(request),
    localAdapterCredential,
    store: identityContributionFor(deps.settings.linkProviders),
  };
}
