import type { Selectable } from 'kysely';

import { namespaceOf } from '../access/roles.js';
import { ACCOUNTS_PERMISSION, ZelkovaError, hasIdPrefix } from '../contracts/index.js';
import type { AccountId, Caller, ClientGrant, GrantId, Permission } from '../contracts/index.js';

import type { ClientGrantsTable } from './database.js';
import type { IdentityDeps } from './deps.js';
import type { AdminAccess, Grants } from './types.js';

/** The field of the consent body that holds the ticked permissions. */
export const CONSENT_PERMISSIONS_FIELD = 'zelkova_permissions';

/** The most values in `zelkova_permissions`. A longer list fails with `invalid_input`. */
export const CONSENT_PERMISSIONS_MAX = 1_000;

/**
 * What the consent hook of the engine needs from identity. The engine reads the HTTP
 * request, and this part decides the grant.
 */
export interface ConsentGrants {
  /**
   * Checks the ticked permissions before Better Auth stores the consent. Each value
   * must be a permission that the account can give to a client.
   * @throws {ZelkovaError} `invalid_input` for a missing list or a wrong value.
   */
  check(accountId: AccountId, ticked: unknown): Promise<void>;
  /**
   * Writes the grant after an accepted consent. It creates the grant, or it replaces
   * the scope of the active grant of the account for the same client.
   */
  record(accountId: AccountId, clientId: string, ticked: unknown): Promise<GrantId>;
}

export interface GrantsContext {
  deps: IdentityDeps;
  /** Access management, after `attachAccess`. */
  access(): AdminAccess;
}

function sessionRequired(actor: Caller): void {
  if (actor.via.kind !== 'session') {
    throw new ZelkovaError('permission_denied', 'Only a caller that signed in with a session can manage client grants.', {
      reason: 'session_required',
    });
  }
}

function invalidPermissions(message: string, details: Record<string, unknown> = {}): never {
  throw new ZelkovaError('invalid_input', message, { field: CONSENT_PERMISSIONS_FIELD, ...details });
}

/** The ticked list in its form: a list of strings, without duplicates, in order. */
function tickedList(ticked: unknown): Permission[] {
  if (!Array.isArray(ticked)) invalidPermissions(`The consent needs ${CONSENT_PERMISSIONS_FIELD}, a list of permissions.`);
  if (ticked.length > CONSENT_PERMISSIONS_MAX) {
    invalidPermissions(`The list ${CONSENT_PERMISSIONS_FIELD} holds more than ${CONSENT_PERMISSIONS_MAX} values.`);
  }
  if (!ticked.every((value): value is string => typeof value === 'string')) {
    invalidPermissions(`Each value of ${CONSENT_PERMISSIONS_FIELD} must be a string.`);
  }
  return [...new Set(ticked as Permission[])].sort();
}

function toGrant(row: Selectable<ClientGrantsTable>): ClientGrant {
  const time = (value: Date | null): string | null => (value === null ? null : new Date(value).toISOString());
  return {
    id: row.id as GrantId,
    accountId: row.account_id as AccountId,
    clientId: row.oauth_client_id,
    clientName: row.client_name,
    scope: row.scope === null ? 'all' : (row.scope as Permission[]),
    createdAt: new Date(row.created_at).toISOString(),
    lastUsedAt: time(row.last_used_at),
    revokedAt: time(row.revoked_at),
  };
}

/**
 * The client grants: the consent decision of the engine, and `Grants` for the
 * `/v1/me/grants` routes.
 */
export function createGrants(context: GrantsContext): { grants: Grants; consent: ConsentGrants } {
  const { deps } = context;

  /**
   * The permissions that the account can give to a client: its permissions in a
   * session, without the `zelkova:` namespace. A grant never carries `zelkova:`
   * permissions, so the consent page does not show them.
   */
  const grantable = async (accountId: AccountId): Promise<ReadonlySet<Permission>> => {
    const access = context.access();
    const caller: Caller = { accountId, accountKind: 'person', via: { kind: 'session' } };
    const all = await access.scope(() => access.effectivePermissions(caller));
    return new Set([...all].filter((p) => namespaceOf(p) !== 'zelkova'));
  };

  /** Resolves if the actor may act on the grants of the account. */
  const mayActFor = async (actor: Caller, accountId: string): Promise<boolean> => {
    if (actor.accountId === accountId) return true;
    const access = context.access();
    const permissions = await access.scope(() => access.effectivePermissions(actor));
    return permissions.has(ACCOUNTS_PERMISSION);
  };

  const consent: ConsentGrants = {
    async check(accountId, ticked) {
      const list = tickedList(ticked);
      const held = await grantable(accountId);
      const unknown = list.filter((p) => !held.has(p));
      if (unknown.length > 0) {
        invalidPermissions('The account cannot give each of these permissions to a client.', { unknown });
      }
    },

    async record(accountId, clientId, ticked) {
      const list = tickedList(ticked);
      // The roles can change between the check and this write, so the write reads them again.
      const held = await grantable(accountId);
      const kept = list.filter((p) => held.has(p));
      // Each permission ticked: the grant follows the roles of the account, now and later.
      const scope = [...held].every((p) => kept.includes(p)) ? null : kept;
      const client = await deps.store.db
        .selectFrom('auth_oauth_clients')
        .select('name')
        .where('client_id', '=', clientId)
        .executeTakeFirst();
      const clientName = client?.name ?? clientId;
      const row = await deps.store.db
        .insertInto('client_grants')
        .values({
          id: deps.ids('grant'),
          account_id: accountId,
          oauth_client_id: clientId,
          client_name: clientName,
          scope,
          created_at: deps.clock.now(),
        })
        .onConflict((oc) =>
          oc
            .columns(['account_id', 'oauth_client_id'])
            .where('revoked_at', 'is', null)
            .doUpdateSet({ scope, client_name: clientName }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id as GrantId;
    },
  };

  const grants: Grants = {
    async list(actor, accountId) {
      sessionRequired(actor);
      if (!(await mayActFor(actor, accountId))) {
        const access = context.access();
        await access.scope(() => access.require(actor, [ACCOUNTS_PERMISSION], { attempt: 'grants.list' }));
      }
      const rows = await deps.store.db
        .selectFrom('client_grants')
        .selectAll()
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return rows.map(toGrant);
    },

    async revoke(actor, grantId) {
      sessionRequired(actor);
      const notFound = (): never => {
        throw new ZelkovaError('not_found', 'The grant does not exist.', { grantId });
      };
      if (!hasIdPrefix(grantId, 'grant')) notFound();
      const target = await deps.store.db
        .selectFrom('client_grants')
        .select('account_id')
        .where('id', '=', grantId)
        .executeTakeFirst();
      // A grant of a different account looks unknown, so the caller learns nothing about it.
      if (target === undefined || !(await mayActFor(actor, target.account_id))) notFound();

      await deps.store.transaction(async (tx) => {
        const row = await tx.selectFrom('client_grants').selectAll().where('id', '=', grantId).forUpdate().executeTakeFirst();
        if (row === undefined) notFound();
        const grant = row as Selectable<ClientGrantsTable>;
        if (grant.revoked_at !== null) return;
        const now = deps.clock.now();
        await tx
          .updateTable('client_grants')
          .set({ revoked_at: now, revoked_by: actor.accountId })
          .where('id', '=', grantId)
          .execute();
        // The client can get no new access token. The access token rows go with them.
        // A JWT access token has no row. The check of the grant on each request refuses it.
        const owner = grant.account_id;
        const client = grant.oauth_client_id;
        await tx.deleteFrom('auth_oauth_access_tokens').where('client_id', '=', client).where('user_id', '=', owner).execute();
        await tx.deleteFrom('auth_oauth_refresh_tokens').where('client_id', '=', client).where('user_id', '=', owner).execute();
        // Without the consent row, Better Auth shows the consent page at the next
        // authorization, and the consent makes a new grant.
        await tx.deleteFrom('auth_oauth_consents').where('client_id', '=', client).where('user_id', '=', owner).execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'grant.revoke', target: grantId, account: owner, client, before: 'active', after: 'revoked' },
        });
      });
    },
  };

  return { grants, consent };
}

/**
 * Removes the consent of the client for the account. The consent hook calls it when
 * the grant write fails. Better Auth then shows the consent page again at the next
 * authorization, so a consent with no grant does not stay.
 */
export async function dropConsent(deps: IdentityDeps, accountId: AccountId, clientId: string): Promise<void> {
  await deps.store.db.deleteFrom('auth_oauth_consents').where('client_id', '=', clientId).where('user_id', '=', accountId).execute();
}
