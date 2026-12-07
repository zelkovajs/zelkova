import { sql } from 'kysely';
import type { Selectable } from 'kysely';

import { MIGRATE_ACTOR, ZelkovaError } from '../contracts/index.js';
import type { AccountId } from '../contracts/index.js';
import { advisoryLockKey } from '../store/index.js';
import type { Transaction } from '../store/index.js';

import type { AccountsTable } from './database.js';
import type { IdentityDeps } from './deps.js';
import { issueInvitation } from './invitations.js';
import type { Account, AccountReader, CreateOwnerInput, RoleReader } from './types.js';

/** `create-owner` holds this advisory lock, so two commands at once create one owner. */
export const OWNER_LOCK = 'zelkova.identity.owner';

/** An invitation of the first owner is valid for 24 hours. */
export const OWNER_INVITATION_TTL_MS = 24 * 60 * 60 * 1_000;

/** The minimal form of an email: one `@` with text on each side, and no space. */
export const EMAIL = /^[^\s@]+@[^\s@]+$/;

export function toAccount(row: Selectable<AccountsTable>, appRoles: readonly string[]): Account {
  return {
    id: row.id as AccountId,
    kind: row.kind,
    displayName: row.display_name,
    email: row.email,
    serviceName: row.service_name,
    status: row.status,
    systemRole: row.system_role,
    appRoles,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Trims and lowercases an email. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * `zelkova accounts create-owner`. Creates an invited account with the system role
 * `owner` and an invitation that is valid for 24 hours.
 *
 * If an invited account has the email, the command makes it the owner and replaces its
 * open invitations. So a second command after an expired invitation works.
 *
 * @throws {ZelkovaError} `conflict` while an active owner exists, or if an account
 *   that is not invited has the email. `invalid_input` for a bad email or name.
 */
export async function createOwner(deps: IdentityDeps, input: CreateOwnerInput): Promise<{ account: Account; inviteUrl: string }> {
  const email = typeof input.email === 'string' ? normalizeEmail(input.email) : '';
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!EMAIL.test(email)) {
    throw new ZelkovaError('invalid_input', 'The owner needs a valid email.', { field: 'email' });
  }
  if (displayName === '') {
    throw new ZelkovaError('invalid_input', 'The owner needs a name.', { field: 'displayName' });
  }
  const roles = [...new Set(input.appRoles ?? [])].sort();
  if (!roles.every((role) => typeof role === 'string' && role.trim() !== '')) {
    throw new ZelkovaError('invalid_input', 'Each role of the owner needs a name.', { field: 'appRoles' });
  }

  return deps.store.transaction(async (tx) => {
    await sql`select pg_advisory_xact_lock(${advisoryLockKey(OWNER_LOCK)}::bigint)`.execute(tx);
    const owner = await tx
      .selectFrom('accounts')
      .select('id')
      .where('system_role', '=', 'owner')
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (owner !== undefined) {
      throw new ZelkovaError('conflict', 'An active owner exists. create-owner works only while no active owner exists.', {
        reason: 'owner_exists',
      });
    }

    const now = deps.clock.now();
    const existing = await tx.selectFrom('accounts').selectAll().where('email', '=', email).executeTakeFirst();
    let row: Selectable<AccountsTable>;
    if (existing === undefined) {
      row = await tx
        .insertInto('accounts')
        .values({
          id: deps.ids('acc'),
          kind: 'person',
          display_name: displayName,
          email,
          service_name: null,
          status: 'invited',
          system_role: 'owner',
          created_by: null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } else if (existing.status === 'invited') {
      row = await tx
        .updateTable('accounts')
        .set({ system_role: 'owner', display_name: displayName, updated_at: now })
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    } else {
      throw new ZelkovaError('conflict', 'Another account has this email.', { reason: 'email_in_use' });
    }

    const accountId = row.id as AccountId;
    // The system assigns the roles, and no account acts. So `assigned_by` is null.
    // The admin entry below records the roles.
    if (roles.length > 0) {
      await tx
        .insertInto('role_assignments')
        .values(roles.map((role) => ({ account_id: accountId, role, assigned_by: null, assigned_at: now })))
        .onConflict((oc) => oc.columns(['account_id', 'role']).doNothing())
        .execute();
    }
    const invitation = await issueInvitation(deps, tx, accountId, null, OWNER_INVITATION_TTL_MS);
    await deps.logger.writeInTx(tx, {
      kind: 'admin',
      outcome: 'ok',
      meta: {
        action: 'account.create-owner',
        target: accountId,
        invitation: invitation.id,
        before: existing === undefined ? 'none' : `${existing.status}/${existing.system_role}`,
        after: 'invited/owner',
        roles: roles.join(','),
      },
    });
    const appRoles = await appRolesOf(tx, accountId);
    return { account: toAccount(row, appRoles), inviteUrl: invitation.url };
  });
}

/**
 * `zelkova accounts reset-factors`: the recovery of a person who lost each factor, also
 * of a sole owner. It ends the open invitations of the active account and issues a new
 * invitation that is valid for 24 hours. The acceptance of the invitation deletes the
 * passkeys and the TOTP row of the account, as for `reissueInvite`. The admin entry
 * `account.reset-factors` has the actor `MIGRATE_ACTOR`, and it goes into the
 * transaction of the invitation.
 *
 * @throws {ZelkovaError} `not_found` for an unknown email or an account that is not an
 *   active person account. Nothing changes.
 */
export async function resetFactors(deps: IdentityDeps, emailInput: string): Promise<{ account: Account; inviteUrl: string }> {
  const email = typeof emailInput === 'string' ? normalizeEmail(emailInput) : '';
  return deps.store.transaction(async (tx) => {
    const row = await tx.selectFrom('accounts').selectAll().where('email', '=', email).forUpdate().executeTakeFirst();
    if (row === undefined || row.kind !== 'person' || row.status !== 'active') {
      throw new ZelkovaError('not_found', 'No active account has this email.', { field: 'email' });
    }
    const accountId = row.id as AccountId;
    const invitation = await issueInvitation(deps, tx, accountId, null, OWNER_INVITATION_TTL_MS);
    await deps.logger.writeInTx(tx, {
      kind: 'admin',
      accountId: MIGRATE_ACTOR,
      outcome: 'ok',
      meta: { action: 'account.reset-factors', target: accountId, invitation: invitation.id },
    });
    return { account: toAccount(row, await appRolesOf(tx, accountId)), inviteUrl: invitation.url };
  });
}

/** The application roles of the account, in name order. */
export async function appRolesOf(db: Transaction | IdentityDeps['store']['db'], accountId: AccountId): Promise<string[]> {
  const rows = await db
    .selectFrom('role_assignments')
    .select('role')
    .where('account_id', '=', accountId)
    .orderBy('role')
    .execute();
  return rows.map((r) => r.role);
}

/** Reads accounts and their roles for access management. */
export function createRoleReader(deps: IdentityDeps): RoleReader {
  const { db } = deps.store;
  return {
    async roles(accountId) {
      const row = await db
        .selectFrom('accounts')
        .select(['kind', 'status', 'system_role'])
        .where('id', '=', accountId)
        .executeTakeFirst();
      if (row === undefined) {
        throw new ZelkovaError('not_found', 'The account does not exist.', { accountId });
      }
      return { kind: row.kind, status: row.status, systemRole: row.system_role, appRoles: await appRolesOf(db, accountId) };
    },

    async assignedAppRoles() {
      const rows = await db
        .selectFrom('role_assignments')
        .select(['role', (eb) => eb.fn.countAll<string>().as('count')])
        .groupBy('role')
        .orderBy('role')
        .execute();
      return new Map(rows.map((r) => [r.role, Number(r.count)]));
    },
  };
}

/** Reads one account with its application roles. */
export function createAccountReader(deps: IdentityDeps): AccountReader {
  const { db } = deps.store;
  return {
    async get(accountId) {
      const row = await db.selectFrom('accounts').selectAll().where('id', '=', accountId).executeTakeFirst();
      if (row === undefined) {
        throw new ZelkovaError('not_found', 'The account does not exist.', { accountId });
      }
      return toAccount(row, await appRolesOf(db, accountId));
    },
  };
}
