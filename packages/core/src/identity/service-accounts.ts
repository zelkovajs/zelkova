import { ACCOUNTS_PERMISSION, NAME_PATTERN, ZelkovaError, hasIdPrefix } from '../contracts/index.js';
import type { AccountId, Permission, ServiceCredential, ServiceCredentialId } from '../contracts/index.js';

import { toAccount } from './accounts.js';
import { ROLES_PERMISSION, requireOf } from './admin.js';
import type { AdminContext } from './admin.js';
import type { AuthEngine } from './engine/port.js';
import type { IdentityAdmin } from './types.js';

// SPECS.md, section Identity, part "Service accounts": the service accounts and their
// client credentials. Decision 0004 states how identity creates each OAuth client.

/** The most active client credentials of one service account. Two let one replace the other without a gap. */
export const SERVICE_CREDENTIAL_MAX = 2;
/** The most characters of the display name of a service account. */
export const SERVICE_DISPLAY_NAME_MAX = 256;

/** The methods of `IdentityAdmin` that this file builds. */
export type ServiceAdminMethod =
  | 'createServiceAccount'
  | 'issueServiceCredential'
  | 'listServiceCredentials'
  | 'revokeServiceCredential';

function invalid(field: string, message: string): never {
  throw new ZelkovaError('invalid_input', message, { field });
}

function credentialNotFound(id: unknown): ZelkovaError {
  return new ZelkovaError('not_found', 'The service credential does not exist.', { credentialId: id });
}

function tooMany(): ZelkovaError {
  return new ZelkovaError(
    'conflict',
    `The service account has ${SERVICE_CREDENTIAL_MAX} active credentials. Revoke one first.`,
    { reason: 'credential_limit' },
  );
}

/**
 * The service account methods of `IdentityAdmin`. Each method checks
 * `zelkova:accounts` first. Then one transaction makes the change and writes the
 * `admin` entry. No entry holds a client secret.
 */
export function createServiceAdmin(
  context: AdminContext,
  engine: Pick<AuthEngine, 'createServiceClient'>,
): Pick<IdentityAdmin, ServiceAdminMethod> {
  const { deps } = context;

  /** The number of active credentials of the account. */
  const activeCount = async (db: typeof deps.store.db, accountId: string): Promise<number> => {
    const row = await db
      .selectFrom('service_credentials')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('account_id', '=', accountId)
      .where('revoked_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  };

  return {
    async createServiceAccount(actor, input) {
      const serviceName = input?.serviceName;
      const displayName = typeof input?.displayName === 'string' ? input.displayName.trim() : '';
      if (typeof serviceName !== 'string' || !NAME_PATTERN.test(serviceName)) {
        invalid('serviceName', `The service name must match ${NAME_PATTERN}.`);
      }
      if (displayName === '' || displayName.length > SERVICE_DISPLAY_NAME_MAX) {
        invalid('displayName', `The display name must have 1 to ${SERVICE_DISPLAY_NAME_MAX} characters.`);
      }
      if (input.appRoles !== undefined && !Array.isArray(input.appRoles)) invalid('appRoles', 'The field appRoles is not a list.');
      const appRoles = [...new Set(input.appRoles ?? [])];

      const permissions: Permission[] = [ACCOUNTS_PERMISSION];
      if (appRoles.length > 0) permissions.push(ROLES_PERMISSION);
      await requireOf(context, actor, permissions, 'admin.createServiceAccount');
      const defined = context.access().roles();
      for (const role of appRoles) {
        if (typeof role !== 'string' || !defined.has(role)) {
          throw new ZelkovaError('invalid_input', `The roles file does not define the role "${String(role)}".`, { field: 'appRoles', role });
        }
      }
      const roles = appRoles.sort();

      return deps.store.transaction(async (tx) => {
        const now = deps.clock.now();
        // A service account always has the system role `member`. It is active at once,
        // because it never accepts an invitation.
        const row = await tx
          .insertInto('accounts')
          .values({
            id: deps.ids('acc'),
            kind: 'service',
            display_name: displayName,
            email: null,
            service_name: serviceName,
            status: 'active',
            system_role: 'member',
            created_by: actor.accountId,
            created_at: now,
            updated_at: now,
          })
          .onConflict((oc) => oc.column('service_name').where('service_name', 'is not', null).doNothing())
          .returningAll()
          .executeTakeFirst();
        if (row === undefined) {
          throw new ZelkovaError('conflict', 'A different service account has this name.', { reason: 'service_name_in_use' });
        }
        if (roles.length > 0) {
          await tx
            .insertInto('role_assignments')
            .values(roles.map((role) => ({ account_id: row.id, role, assigned_by: actor.accountId, assigned_at: now })))
            .execute();
        }
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'account.create-service',
            target: row.id,
            serviceName,
            before: 'none',
            after: 'active/member',
            roles: roles.join(','),
          },
        });
        return toAccount(row, roles);
      });
    },

    async issueServiceCredential(actor, accountId) {
      await requireOf(context, actor, [ACCOUNTS_PERMISSION], 'admin.issueServiceCredential');
      const target =
        typeof accountId === 'string'
          ? await deps.store.db.selectFrom('accounts').select(['kind', 'service_name']).where('id', '=', accountId).executeTakeFirst()
          : undefined;
      if (target === undefined) throw new ZelkovaError('not_found', 'The account does not exist.', { accountId });
      if (target.kind !== 'service' || target.service_name === null) {
        invalid('accountId', 'Only a service account has client credentials.');
      }
      // A first check, so a full account creates no client. The transaction checks again.
      if ((await activeCount(deps.store.db, accountId)) >= SERVICE_CREDENTIAL_MAX) throw tooMany();

      // Better Auth writes the client outside the transaction below. If the transaction
      // fails, the client goes, so no client stays without a credential row.
      const client = await engine.createServiceClient(actor.accountId, `Service account ${target.service_name}`);
      try {
        const id = await deps.store.transaction(async (tx) => {
          // The lock of the account row makes two issues at the same moment count one after the other.
          await tx.selectFrom('accounts').select('id').where('id', '=', accountId).forUpdate().executeTakeFirstOrThrow();
          if ((await activeCount(tx, accountId)) >= SERVICE_CREDENTIAL_MAX) throw tooMany();
          const row = await tx
            .insertInto('service_credentials')
            .values({
              id: deps.ids('svc'),
              account_id: accountId,
              oauth_client_id: client.clientId,
              created_by: actor.accountId,
              created_at: deps.clock.now(),
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          await deps.logger.writeInTx(tx, {
            kind: 'admin',
            accountId: actor.accountId,
            outcome: 'ok',
            meta: { action: 'service-credential.issue', target: row.id, account: accountId, client: client.clientId, before: 'none', after: 'active' },
          });
          return row.id as ServiceCredentialId;
        });
        return { id, clientId: client.clientId, clientSecret: client.clientSecret };
      } catch (error) {
        await deps.store.db.deleteFrom('auth_oauth_clients').where('client_id', '=', client.clientId).execute();
        throw error;
      }
    },

    async listServiceCredentials(actor, accountId) {
      await requireOf(context, actor, [ACCOUNTS_PERMISSION], 'admin.listServiceCredentials');
      const target =
        typeof accountId === 'string'
          ? await deps.store.db.selectFrom('accounts').select('kind').where('id', '=', accountId).executeTakeFirst()
          : undefined;
      if (target === undefined) throw new ZelkovaError('not_found', 'The account does not exist.', { accountId });
      if (target.kind !== 'service') invalid('accountId', 'Only a service account has client credentials.');
      const rows = await deps.store.db
        .selectFrom('service_credentials')
        .select(['id', 'oauth_client_id', 'created_at', 'last_used_at'])
        .where('account_id', '=', accountId)
        .where('revoked_at', 'is', null)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return rows.map(
        (row): ServiceCredential => ({
          id: row.id as ServiceCredentialId,
          clientId: row.oauth_client_id,
          createdAt: row.created_at.toISOString(),
          lastUsedAt: row.last_used_at?.toISOString() ?? null,
        }),
      );
    },

    async revokeServiceCredential(actor, id) {
      await requireOf(context, actor, [ACCOUNTS_PERMISSION], 'admin.revokeServiceCredential');
      if (typeof id !== 'string' || !hasIdPrefix(id, 'svc')) throw credentialNotFound(id);
      await deps.store.transaction(async (tx) => {
        const row = await tx
          .selectFrom('service_credentials')
          .select(['account_id', 'oauth_client_id', 'revoked_at'])
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined) throw credentialNotFound(id);
        // A revoked credential is no change, so no entry.
        if (row.revoked_at !== null) return;
        await tx.updateTable('service_credentials').set({ revoked_at: deps.clock.now() }).where('id', '=', id).execute();
        // Without its client, the token endpoint gives no new token, and no secret hash
        // stays. `Authenticator.bearer` reads the row, so a token that has not expired fails too.
        await tx.deleteFrom('auth_oauth_clients').where('client_id', '=', row.oauth_client_id).execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'service-credential.revoke',
            target: id,
            account: row.account_id as AccountId,
            client: row.oauth_client_id,
            before: 'active',
            after: 'revoked',
          },
        });
      });
    },
  };
}
