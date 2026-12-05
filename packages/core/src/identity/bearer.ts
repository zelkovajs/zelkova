import { ZelkovaError } from '../contracts/index.js';
import type { AccountId, Caller, GrantId, Permission } from '../contracts/index.js';

import type { IdentityDeps } from './deps.js';
import { suspendedError } from './engine/better-auth.js';
import { apiResource, mcpResource } from './engine/oauth.js';
import type { AuthEngine } from './engine/port.js';
import type { TokenResource } from './types.js';

/** A successful check changes `last_used_at` of a grant or a service credential at most once in this time. */
export const GRANT_USE_INTERVAL_MS = 60_000;

/** The resource URL of a resource name: `<publicUrl>/v1` or `<publicUrl>/mcp`. */
export function resourceUrl(publicUrl: string, resource: TokenResource): string {
  return resource === 'api' ? apiResource(publicUrl) : mcpResource(publicUrl);
}

function invalidToken(): ZelkovaError {
  return new ZelkovaError('unauthenticated', 'The access token is not valid for this resource.');
}

/**
 * `Authenticator.bearer`. SPECS.md, section Identity, part "Authenticating a request",
 * states the checks and their order. A token of a client grant needs an active grant for
 * the subject and the client. A token of client credentials needs an active
 * `service_credentials` row for its client. Both need an active account.
 *
 * A token of client credentials names its client in both `sub` and `azp` (decision
 * 0004). A token of a client grant names the account in `sub`, so the two differ.
 */
export function createBearer(
  deps: IdentityDeps,
  engine: Pick<AuthEngine, 'verifyAccessToken'>,
): (token: string, resource: TokenResource) => Promise<Caller> {
  // The condition keeps the writes to one a minute for each row.
  const touch = async (table: 'client_grants' | 'service_credentials', id: string): Promise<void> => {
    const now = deps.clock.now();
    await deps.store.db
      .updateTable(table)
      .set({ last_used_at: now })
      .where('id', '=', id)
      .where((eb) =>
        eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<=', new Date(now.getTime() - GRANT_USE_INTERVAL_MS))]),
      )
      .execute();
  };

  const activeAccount = async (accountId: string): Promise<'person' | 'service'> => {
    const account = await deps.store.db.selectFrom('accounts').select(['kind', 'status']).where('id', '=', accountId).executeTakeFirst();
    if (account === undefined || account.status === 'invited') {
      throw new ZelkovaError('unauthenticated', 'The access token has no active account.', { reason: 'not_active' });
    }
    if (account.status === 'suspended') throw suspendedError();
    return account.kind;
  };

  return async (token, resource) => {
    const claims = await engine.verifyAccessToken(token, resourceUrl(deps.settings.publicUrl, resource));
    if (claims === null) throw invalidToken();

    // The read of the grant or the credential on each request makes a revoke apply at
    // once, also while the access token has not expired.
    if (claims.subject === claims.clientId) {
      const credential = await deps.store.db
        .selectFrom('service_credentials')
        .select(['id', 'account_id'])
        .where('oauth_client_id', '=', claims.clientId)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (credential === undefined) throw invalidToken();
      const accountKind = await activeAccount(credential.account_id);
      await touch('service_credentials', credential.id);
      return { accountId: credential.account_id as AccountId, accountKind, via: { kind: 'service-credentials' } };
    }

    const grant = await deps.store.db
      .selectFrom('client_grants')
      .select(['id', 'client_name', 'scope'])
      .where('account_id', '=', claims.subject)
      .where('oauth_client_id', '=', claims.clientId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (grant === undefined) throw invalidToken();
    const accountKind = await activeAccount(claims.subject);
    await touch('client_grants', grant.id);

    return {
      accountId: claims.subject as AccountId,
      accountKind,
      via: { kind: 'grant', grantId: grant.id as GrantId, clientName: grant.client_name },
      ...(grant.scope !== null ? { grantScope: new Set(grant.scope as Permission[]) } : {}),
    };
  };
}
