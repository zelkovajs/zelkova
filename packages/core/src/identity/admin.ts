import { sql } from 'kysely';
import type { Selectable } from 'kysely';

import { SYSTEM_ROLES } from '../access/roles.js';
import { ACCOUNTS_PERMISSION, ADMINS_PERMISSION, ROLES_PERMISSION, ZelkovaError, hasIdPrefix } from '../contracts/index.js';
import type { AccountId, Caller, Permission } from '../contracts/index.js';
import { advisoryLockKey } from '../store/index.js';
import type { Transaction } from '../store/index.js';

import { EMAIL, OWNER_LOCK, appRolesOf, normalizeEmail, toAccount } from './accounts.js';
import type { AdapterAdminMethod } from './adapters.js';
import type { ServiceAdminMethod } from './service-accounts.js';
import type { AccountsTable } from './database.js';
import type { IdentityDeps } from './deps.js';
import { factorRuleApplies } from './engine/factors.js';
import { issueInvitation } from './invitations.js';
import type { Account, AccountStatus, AdminAccess, IdentityAdmin, SystemRole } from './types.js';

// The core contracts own the permissions, because the console reads them.
export { ACCOUNTS_PERMISSION, ADMINS_PERMISSION, ROLES_PERMISSION };

export const ACCOUNT_LIST_LIMIT_DEFAULT = 50;
export const ACCOUNT_LIST_LIMIT_MAX = 200;
/** The most characters of the reason of a suspension. */
export const SUSPEND_REASON_MAX = 1_000;

const STATUSES: readonly AccountStatus[] = ['invited', 'active', 'suspended'];
const KINDS: readonly Account['kind'][] = ['person', 'service'];

export interface AdminContext {
  deps: IdentityDeps;
  /** Access management, after `attachAccess`. */
  access(): AdminAccess;
  /** Runs after the commit of a suspension. */
  suspended(accountId: AccountId): void;
}

function invalid(field: string, message: string): never {
  throw new ZelkovaError('invalid_input', message, { field });
}

function elevated(role: SystemRole): boolean {
  return role === 'admin' || role === 'owner';
}

/**
 * The passkey count and the TOTP flag of each account with a factor, for one page of the
 * account list. An account with no factor has no entry.
 * Only counts and flags leave this function: no passkey ID, credential ID or TOTP data.
 */
async function factorCounts(deps: IdentityDeps, ids: string[]): Promise<Map<string, { passkeys: number; totp: boolean }>> {
  const found = new Map<string, { passkeys: number; totp: boolean }>();
  if (ids.length === 0) return found;
  const passkeys = await deps.store.db
    .selectFrom('auth_passkeys')
    .select((eb) => ['user_id', eb.fn.countAll<string>().as('count')])
    .where('user_id', 'in', ids)
    .groupBy('user_id')
    .execute();
  const totp = await deps.store.db.selectFrom('auth_users').select('id').where('id', 'in', ids).where('two_factor_enabled', '=', true).execute();
  for (const row of passkeys) found.set(row.user_id, { passkeys: Number(row.count), totp: false });
  for (const row of totp) found.set(row.id, { passkeys: found.get(row.id)?.passkeys ?? 0, totp: true });
  return found;
}

/** Checks the permissions of the actor in a fresh scope, so the check reads the current roles. */
export async function requireOf(context: AdminContext, actor: Caller, permissions: readonly Permission[], attempt: string): Promise<void> {
  const access = context.access();
  await access.scope(() => access.require(actor, permissions, { attempt }));
}

/** The account row, locked for the rest of the transaction. */
async function lockedAccount(tx: Transaction, accountId: AccountId): Promise<Selectable<AccountsTable>> {
  const row =
    typeof accountId === 'string'
      ? await tx.selectFrom('accounts').selectAll().where('id', '=', accountId).forUpdate().executeTakeFirst()
      : undefined;
  if (row === undefined) throw new ZelkovaError('not_found', 'The account does not exist.', { accountId });
  return row;
}

/** The target row, read outside the transaction, for the permission check. */
async function targetOf(deps: IdentityDeps, accountId: AccountId): Promise<Selectable<AccountsTable>> {
  const row =
    typeof accountId === 'string'
      ? await deps.store.db.selectFrom('accounts').selectAll().where('id', '=', accountId).executeTakeFirst()
      : undefined;
  if (row === undefined) throw new ZelkovaError('not_found', 'The account does not exist.', { accountId });
  return row;
}

function roleName(context: AdminContext, role: unknown, mustExist: boolean): string {
  if (typeof role !== 'string' || role.trim() === '') invalid('role', 'The role needs a name.');
  if (mustExist && !context.access().roles().has(role)) {
    throw new ZelkovaError('invalid_input', `The roles file does not define the role "${role}".`, { field: 'role', role });
  }
  return role;
}

function encodeCursor(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url');
}

function decodeCursor(cursor: unknown): string {
  const id = typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (!hasIdPrefix(id, 'acc')) invalid('cursor', 'The cursor is not valid.');
  return id;
}

/**
 * `IdentityAdmin` of milestones 2 and 5. Each method checks the permissions first. Then one
 * transaction makes the change and writes the `admin` entry. A failed change rolls
 * the entry back with it. `adapters.ts` builds the adapter methods, and
 * `service-accounts.ts` builds the service account methods.
 */
export function createIdentityAdmin(context: AdminContext): Omit<IdentityAdmin, AdapterAdminMethod | ServiceAdminMethod> {
  const { deps } = context;

  /**
   * A target with the system role `admin` or `owner` needs `zelkova:admins`. The
   * check reads the role before the transaction. The transaction checks it again on
   * the locked row, so a promotion between the two reads cannot pass.
   */
  const checkTarget = async (actor: Caller, accountId: AccountId, attempt: string): Promise<SystemRole> => {
    const target = await targetOf(deps, accountId);
    const permissions = elevated(target.system_role) ? [ACCOUNTS_PERMISSION, ADMINS_PERMISSION] : [ACCOUNTS_PERMISSION];
    await requireOf(context, actor, permissions, attempt);
    return target.system_role;
  };

  const sameRole = (checked: SystemRole, row: Selectable<AccountsTable>): void => {
    if (!elevated(checked) && elevated(row.system_role)) {
      throw new ZelkovaError('conflict', 'The system role of the account changed. Try again.', { reason: 'role_changed' });
    }
  };

  return {
    async invite(actor, input) {
      const email = typeof input?.email === 'string' ? normalizeEmail(input.email) : '';
      const displayName = typeof input?.displayName === 'string' ? input.displayName.trim() : '';
      const systemRole = input?.systemRole ?? 'member';
      if (!EMAIL.test(email)) invalid('email', 'The invitation needs a valid email.');
      if (displayName === '') invalid('displayName', 'The invitation needs a name.');
      if (!SYSTEM_ROLES.includes(systemRole)) invalid('systemRole', 'The system role is not owner, admin or member.');
      if (input.appRoles !== undefined && !Array.isArray(input.appRoles)) invalid('appRoles', 'The field appRoles is not a list.');
      const appRoles = [...new Set(input.appRoles ?? [])];

      const permissions: Permission[] = [ACCOUNTS_PERMISSION];
      if (elevated(systemRole)) permissions.push(ADMINS_PERMISSION);
      if (appRoles.length > 0) permissions.push(ROLES_PERMISSION);
      await requireOf(context, actor, permissions, 'admin.invite');
      const roles = appRoles.map((role) => roleName(context, role, true)).sort();

      return deps.store.transaction(async (tx) => {
        const used = await tx.selectFrom('accounts').select('id').where('email', '=', email).executeTakeFirst();
        if (used !== undefined) {
          throw new ZelkovaError('conflict', 'A different account uses this email.', { reason: 'email_in_use' });
        }
        const now = deps.clock.now();
        const row = await tx
          .insertInto('accounts')
          .values({
            id: deps.ids('acc'),
            kind: 'person',
            display_name: displayName,
            email,
            service_name: null,
            status: 'invited',
            system_role: systemRole,
            created_by: actor.accountId,
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const accountId = row.id as AccountId;
        if (roles.length > 0) {
          await tx
            .insertInto('role_assignments')
            .values(roles.map((role) => ({ account_id: accountId, role, assigned_by: actor.accountId, assigned_at: now })))
            .execute();
        }
        const invitation = await issueInvitation(deps, tx, accountId, actor.accountId, deps.settings.invitationTtlMs);
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'account.invite',
            target: accountId,
            invitation: invitation.id,
            before: 'none',
            after: `invited/${systemRole}`,
            roles: roles.join(','),
          },
        });
        return { account: toAccount(row, roles), inviteUrl: invitation.url };
      });
    },

    async reissueInvite(actor, accountId) {
      const checked = await checkTarget(actor, accountId, 'admin.reissueInvite');
      return deps.store.transaction(async (tx) => {
        const row = await lockedAccount(tx, accountId);
        sameRole(checked, row);
        if (row.kind !== 'person') invalid('accountId', 'A service account has no invitation.');
        if (row.status === 'suspended') {
          throw new ZelkovaError('conflict', 'The account is suspended. Reactivate it first.', { reason: 'suspended' });
        }
        const invitation = await issueInvitation(deps, tx, accountId, actor.accountId, deps.settings.invitationTtlMs);
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'account.reissue-invite',
            target: accountId,
            invitation: invitation.id,
            before: row.status,
            after: row.status,
          },
        });
        return { inviteUrl: invitation.url };
      });
    },

    async suspend(actor, accountId, reason) {
      const text = typeof reason === 'string' ? reason.trim() : '';
      if (text === '' || text.length > SUSPEND_REASON_MAX) {
        invalid('reason', `The reason must have 1 to ${SUSPEND_REASON_MAX} characters.`);
      }
      const checked = await checkTarget(actor, accountId, 'admin.suspend');
      const changed = await deps.store.transaction(async (tx) => {
        // The lock of create-owner serializes each change that can end the last active owner.
        await sql`select pg_advisory_xact_lock(${advisoryLockKey(OWNER_LOCK)}::bigint)`.execute(tx);
        const row = await lockedAccount(tx, accountId);
        sameRole(checked, row);
        if (row.status === 'suspended') return false;
        if (row.status === 'active' && row.system_role === 'owner') {
          const other = await tx
            .selectFrom('accounts')
            .select('id')
            .where('system_role', '=', 'owner')
            .where('status', '=', 'active')
            .where('id', '!=', accountId)
            .executeTakeFirst();
          if (other === undefined) {
            throw new ZelkovaError('conflict', 'The account is the last active owner. Make a different owner first.', {
              reason: 'last_owner',
            });
          }
        }
        const now = deps.clock.now();
        await tx
          .updateTable('accounts')
          .set({ status: 'suspended', suspended_at: now, suspended_by: actor.accountId, updated_at: now })
          .where('id', '=', accountId)
          .execute();
        await tx.deleteFrom('auth_sessions').where('user_id', '=', accountId).execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'account.suspend', target: accountId, before: row.status, after: 'suspended' },
          // The reason is free text from the administrator, so it goes into the encrypted data.
          data: { reason: text },
        });
        return true;
      });
      if (changed) context.suspended(accountId);
    },

    async reactivate(actor, accountId) {
      const checked = await checkTarget(actor, accountId, 'admin.reactivate');
      await deps.store.transaction(async (tx) => {
        const row = await lockedAccount(tx, accountId);
        sameRole(checked, row);
        if (row.status !== 'suspended') return;
        // A person who never accepted an invitation has no password, so the account is invited again.
        const user = await tx.selectFrom('auth_users').select('id').where('id', '=', accountId).executeTakeFirst();
        const after: AccountStatus = row.kind === 'person' && user === undefined ? 'invited' : 'active';
        await tx
          .updateTable('accounts')
          .set({ status: after, suspended_at: null, suspended_by: null, updated_at: deps.clock.now() })
          .where('id', '=', accountId)
          .execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'account.reactivate', target: accountId, before: 'suspended', after },
        });
      });
    },

    async setSystemRole(actor, accountId, role) {
      if (!SYSTEM_ROLES.includes(role)) invalid('role', 'The system role is not owner, admin or member.');
      // Only a session holds a `zelkova:` permission, so the check also refuses a caller without a session.
      await requireOf(context, actor, [ADMINS_PERMISSION], 'admin.setSystemRole');
      await deps.store.transaction(async (tx) => {
        // The lock of create-owner serializes each change that can end the last active owner.
        await sql`select pg_advisory_xact_lock(${advisoryLockKey(OWNER_LOCK)}::bigint)`.execute(tx);
        const row = await lockedAccount(tx, accountId);
        if (row.kind === 'service' && elevated(role)) {
          invalid('role', 'A service account always has the system role member.');
        }
        // A role equal to the current role is no change, so no entry.
        if (row.system_role === role) return;
        if (row.status === 'active' && row.system_role === 'owner') {
          const other = await tx
            .selectFrom('accounts')
            .select('id')
            .where('system_role', '=', 'owner')
            .where('status', '=', 'active')
            .where('id', '!=', accountId)
            .executeTakeFirst();
          if (other === undefined) {
            throw new ZelkovaError('conflict', 'The account is the last active owner. Make a different owner first.', {
              reason: 'last_owner',
            });
          }
        }
        await tx.updateTable('accounts').set({ system_role: role, updated_at: deps.clock.now() }).where('id', '=', accountId).execute();
        // A change to member ends no session, because access management reads the role at the next request.
        if (elevated(role)) await tx.deleteFrom('auth_sessions').where('user_id', '=', accountId).execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'account.set-system-role', target: accountId, before: row.system_role, after: role },
        });
      });
    },

    async assignRole(actor, accountId, role) {
      await requireOf(context, actor, [ROLES_PERMISSION], 'admin.assignRole');
      const name = roleName(context, role, true);
      await deps.store.transaction(async (tx) => {
        await lockedAccount(tx, accountId);
        const added = await tx
          .insertInto('role_assignments')
          .values({ account_id: accountId, role: name, assigned_by: actor.accountId, assigned_at: deps.clock.now() })
          .onConflict((oc) => oc.columns(['account_id', 'role']).doNothing())
          .returning('role')
          .executeTakeFirst();
        // A role that the account holds already is no change, so no entry.
        if (added === undefined) return;
        const roles = await appRolesOf(tx, accountId);
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'role.assign',
            target: accountId,
            role: name,
            before: roles.filter((r) => r !== name).join(','),
            after: roles.join(','),
          },
        });
      });
    },

    async removeRole(actor, accountId, role) {
      await requireOf(context, actor, [ROLES_PERMISSION], 'admin.removeRole');
      const name = roleName(context, role, false);
      await deps.store.transaction(async (tx) => {
        await lockedAccount(tx, accountId);
        const removed = await tx
          .deleteFrom('role_assignments')
          .where('account_id', '=', accountId)
          .where('role', '=', name)
          .returning('role')
          .executeTakeFirst();
        if (removed === undefined) return;
        const roles = await appRolesOf(tx, accountId);
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'role.remove',
            target: accountId,
            role: name,
            before: [...roles, name].sort().join(','),
            after: roles.join(','),
          },
        });
      });
    },

    async listAccounts(actor, query) {
      const q = query ?? {};
      const limit = q.limit ?? ACCOUNT_LIST_LIMIT_DEFAULT;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > ACCOUNT_LIST_LIMIT_MAX) {
        invalid('limit', `The limit must be a whole number from 1 to ${ACCOUNT_LIST_LIMIT_MAX}.`);
      }
      if (q.status !== undefined && !STATUSES.includes(q.status)) invalid('status', 'The status is not invited, active or suspended.');
      if (q.kind !== undefined && !KINDS.includes(q.kind)) invalid('kind', 'The kind is not person or service.');
      if (q.role !== undefined && (typeof q.role !== 'string' || q.role === '')) invalid('role', 'The role needs a name.');
      const after = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
      await requireOf(context, actor, [ACCOUNTS_PERMISSION], 'admin.listAccounts');

      let select = deps.store.db.selectFrom('accounts').selectAll();
      if (q.status !== undefined) select = select.where('status', '=', q.status);
      if (q.kind !== undefined) select = select.where('kind', '=', q.kind);
      if (q.role !== undefined) {
        const role = q.role;
        select = select.where((eb) =>
          eb.exists(
            eb
              .selectFrom('role_assignments')
              .select('role_assignments.role')
              .whereRef('role_assignments.account_id', '=', 'accounts.id')
              .where('role_assignments.role', '=', role),
          ),
        );
      }
      if (after !== undefined) select = select.where('id', '>', after);
      const rows = await select.orderBy('id').limit(limit + 1).execute();
      const page = rows.slice(0, limit);

      const ids = page.map((row) => row.id);
      const assignments =
        ids.length === 0
          ? []
          : await deps.store.db
              .selectFrom('role_assignments')
              .select(['account_id', 'role'])
              .where('account_id', 'in', ids)
              .orderBy('role')
              .execute();
      const rolesOf = new Map<string, string[]>();
      for (const a of assignments) (rolesOf.get(a.account_id) ?? rolesOf.set(a.account_id, []).get(a.account_id))?.push(a.role);
      const factorsOf = await factorCounts(deps, page.filter((row) => row.kind === 'person').map((row) => row.id));
      const items = page.map((row) => ({
        ...toAccount(row, rolesOf.get(row.id) ?? []),
        factors:
          row.kind === 'person'
            ? { ...(factorsOf.get(row.id) ?? { passkeys: 0, totp: false }), required: factorRuleApplies(deps, row.system_role) }
            : null,
      }));
      const last = page[page.length - 1];
      return rows.length > limit && last !== undefined ? { items, next: encodeCursor(last.id) } : { items };
    },
  };
}
