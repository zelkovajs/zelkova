import { ZelkovaError } from '../contracts/index.js';
import type { AccountId, InvitationId, Timestamp } from '../contracts/index.js';
import type { Transaction } from '../store/index.js';

import type { IdentityDeps } from './deps.js';
import { hashToken, newToken } from './tokens.js';

/** The path of the console page that accepts an invitation. */
export const INVITE_PATH = '/invite/';

/** An invitation from `admin.invite` or `admin.reissueInvite` is valid for 7 days. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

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
 * Step 3 of the invitation flow, after Better Auth has the user row and the password:
 * in one transaction, marks the invitation used, sets the account `active`, and writes
 * the admin entry. For a password reset of an active account, the transaction
 * deletes the sessions of the account instead. The caller then starts a new session.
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
    // A password reset ends each existing session.
    if (invitation.status === 'active') {
      await tx.deleteFrom('auth_sessions').where('user_id', '=', invitation.accountId).execute();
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
      },
    });
  });
}
