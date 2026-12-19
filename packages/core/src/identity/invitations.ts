import { ZelkovaError } from '../contracts/index.js';
import type { AccountId, InvitationId, Timestamp } from '../contracts/index.js';
import type { Transaction } from '../store/index.js';

import type { IdentityDeps } from './deps.js';
import { hashToken, newToken } from './tokens.js';

/** The path of the console page that accepts an invitation. */
export const INVITE_PATH = '/invite/';

/** An invitation that a person can still accept. */
export interface OpenInvitation {
  id: InvitationId;
  accountId: AccountId;
  email: string;
  displayName: string;
  /** `active` for a password reset from `reissueInvite`. */
  status: 'invited' | 'active';
  expiresAt: Timestamp;
}

/**
 * Ends the open invitations of the account and issues a new one in the transaction.
 * The token goes only into the returned URL. The table holds its SHA-256.
 */
export async function issueInvitation(
  deps: IdentityDeps,
  tx: Transaction,
  accountId: AccountId,
  createdBy: AccountId | null,
  ttlMs: number,
): Promise<{ id: InvitationId; url: string; expiresAt: Timestamp }> {
  const now = deps.clock.now();
  await tx
    .updateTable('invitations')
    .set({ expires_at: now })
    .where('account_id', '=', accountId)
    .where('used_at', 'is', null)
    .where('expires_at', '>', now)
    .execute();
  const token = newToken();
  const id = deps.ids('inv');
  const expiresAt = new Date(now.getTime() + ttlMs);
  await tx
    .insertInto('invitations')
    .values({
      id,
      account_id: accountId,
      token_hash: hashToken(token),
      expires_at: expiresAt,
      created_by: createdBy,
      created_at: now,
    })
    .execute();
  return { id, url: `${deps.settings.publicUrl}${INVITE_PATH}${token}`, expiresAt: expiresAt.toISOString() };
}

/**
 * Finds the invitation of a token. An unknown, expired or used token, or an account
 * that is suspended, gives `not_found`. The error does not say which. An invitation
 * of an active account is a password reset.
 */
export async function findOpenInvitation(deps: IdentityDeps, token: string): Promise<OpenInvitation> {
  const notFound = new ZelkovaError('not_found', 'The invitation does not exist or has expired. Ask for a new invitation.');
  if (typeof token !== 'string' || token === '') throw notFound;
  const row = await deps.store.db
    .selectFrom('invitations')
    .innerJoin('accounts', 'accounts.id', 'invitations.account_id')
    .select([
      'invitations.id as id',
      'invitations.account_id as account_id',
      'invitations.expires_at as expires_at',
      'invitations.used_at as used_at',
      'accounts.email as email',
      'accounts.display_name as display_name',
      'accounts.status as status',
      'accounts.kind as kind',
    ])
    .where('invitations.token_hash', '=', hashToken(token))
    .executeTakeFirst();
  const now = deps.clock.now().getTime();
  if (
    row === undefined ||
    row.used_at !== null ||
    new Date(row.expires_at).getTime() <= now ||
    row.status === 'suspended' ||
    row.kind !== 'person' ||
    row.email === null
  ) {
    throw notFound;
  }
  return {
    id: row.id as InvitationId,
    accountId: row.account_id as AccountId,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/**
 * The acceptance of an invitation, after Better Auth has the user row and the password:
 * in one transaction, marks the invitation used, sets the account `active`, and writes
 * the admin entry. The invitation of an active account is the reset of each credential.
 * So the transaction also deletes the sessions, the passkeys and the TOTP row of the
 * account, and the admin entry records the reset. The caller then starts a new session.
 *
 * @throws {ZelkovaError} `not_found` if a second request used the invitation first.
 */
export async function completeInvitation(deps: IdentityDeps, invitation: OpenInvitation): Promise<void> {
  await deps.store.transaction(async (tx) => {
    const now = deps.clock.now();
    const used = await tx
      .updateTable('invitations')
      .set({ used_at: now })
      .where('id', '=', invitation.id)
      .where('used_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    const activated = await tx
      .updateTable('accounts')
      .set({ status: 'active', updated_at: now })
      .where('id', '=', invitation.accountId)
      .where('status', '=', invitation.status)
      .returning('id')
      .executeTakeFirst();
    if (used === undefined || activated === undefined) {
      throw new ZelkovaError('not_found', 'The invitation does not exist or has expired. Ask for a new invitation.');
    }
    // A reset ends each existing session and deletes each factor. The person then
    // enrolls again. Until this point, the old factors stay in force.
    let reset: { passkeysDeleted: number; totpDeleted: boolean } | undefined;
    if (invitation.status === 'active') {
      await tx.deleteFrom('auth_sessions').where('user_id', '=', invitation.accountId).execute();
      const passkeys = await tx.deleteFrom('auth_passkeys').where('user_id', '=', invitation.accountId).executeTakeFirst();
      const totp = await tx.deleteFrom('auth_two_factors').where('user_id', '=', invitation.accountId).executeTakeFirst();
      await tx.updateTable('auth_users').set({ two_factor_enabled: false }).where('id', '=', invitation.accountId).execute();
      reset = { passkeysDeleted: Number(passkeys.numDeletedRows), totpDeleted: totp.numDeletedRows > 0n };
    }
    await deps.logger.writeInTx(tx, {
      kind: 'admin',
      accountId: invitation.accountId,
      outcome: 'ok',
      meta: {
        action: 'invitation.accept',
        target: invitation.accountId,
        invitation: invitation.id,
        before: invitation.status,
        after: 'active',
        ...reset,
      },
    });
  });
}

/**
 * Undoes `completeInvitation` after a credential write failed. In one transaction, it
 * marks the invitation not used, sets an invited account back to `invited`, and writes
 * the `invitation.reopen` admin entry. The person can then accept the invitation again.
 * The factors and the sessions that a reset deleted stay deleted. If the account has a
 * newer invitation, a reissue replaced this one, so it stays used.
 */
export async function reopenInvitation(deps: IdentityDeps, invitation: OpenInvitation): Promise<void> {
  await deps.store.transaction(async (tx) => {
    const reopened = await tx
      .updateTable('invitations')
      .set({ used_at: null })
      .where('id', '=', invitation.id)
      .where('used_at', 'is not', null)
      .where(({ exists, not, selectFrom }) =>
        not(
          exists(
            selectFrom('invitations as newer')
              .select('newer.id')
              .where('newer.account_id', '=', invitation.accountId)
              .where('newer.id', '!=', invitation.id)
              .whereRef('newer.created_at', '>=', 'invitations.created_at'),
          ),
        ),
      )
      .returning('id')
      .executeTakeFirst();
    if (reopened === undefined) return;
    if (invitation.status === 'invited') {
      await tx
        .updateTable('accounts')
        .set({ status: 'invited', updated_at: deps.clock.now() })
        .where('id', '=', invitation.accountId)
        .where('status', '=', 'active')
        .execute();
    }
    await deps.logger.writeInTx(tx, {
      kind: 'admin',
      accountId: invitation.accountId,
      outcome: 'ok',
      meta: { action: 'invitation.reopen', target: invitation.accountId, invitation: invitation.id, before: 'active', after: invitation.status },
    });
  });
}
