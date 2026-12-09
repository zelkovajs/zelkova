import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

import type { Selectable } from 'kysely';

import { ACCOUNTS_PERMISSION, ZelkovaError, hasIdPrefix } from '../contracts/index.js';
import type { AccountId, Caller, LinkBlock, LinkId } from '../contracts/index.js';
import type { Transaction } from '../store/index.js';

import { ADAPTER_TEXT_MAX } from './adapters.js';
import type { LinkChallengesTable, LinkedIdentitiesTable } from './database.js';
import type { IdentityDeps } from './deps.js';
import { discover, exchange } from './link-oidc.js';
import type { ProviderEndpoints } from './link-oidc.js';
import { hashToken, newToken } from './tokens.js';
import type { AdminAccess, LinkedIdentity, Links } from './types.js';

// SPECS.md, section Identity, part 4: "Linking a channel account", flows 1, 2 and 3.

/** The path of the link page. The link URL is `<publicUrl>/link/<token>`. */
export const LINK_PATH = '/link/';
/** The console page that the sign-in of a chat service returns to: the redirect URL of flow 1. */
export const LINK_CALLBACK_PATH = '/account/link-callback';
/** How long a `state` of flow 1 stays valid. */
export const LINK_STATE_TTL_MS = 10 * 60_000;
/** The fifth wrong code deletes the challenge. */
export const LINK_CODE_MAX_ATTEMPTS = 5;

/** The page size of `listBlocks` without a limit, and the largest limit. */
export const LINK_BLOCK_LIMIT_DEFAULT = 50;
export const LINK_BLOCK_LIMIT_MAX = 200;

const CODE_PATTERN = /^\d{6}$/;

/** The sort key of a block: the time, the provider, the tenant and the external ID. */
type BlockKey = [createdAt: string, provider: string, tenant: string, externalId: string];

/** The cursor of `listBlocks` is the sort key of the last block on the page, as JSON in base64url. */
function encodeBlockCursor(key: BlockKey): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

function decodeBlockCursor(cursor: unknown): BlockKey {
  let key: unknown;
  try {
    key = typeof cursor === 'string' ? JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) : undefined;
  } catch {
    key = undefined;
  }
  if (
    !Array.isArray(key) ||
    key.length !== 4 ||
    !key.every((part) => typeof part === 'string') ||
    Number.isNaN(Date.parse(key[0] as string))
  ) {
    throw new ZelkovaError('invalid_input', 'The cursor is not valid.', { field: 'cursor' });
  }
  return key as BlockKey;
}

export interface LinksContext {
  deps: IdentityDeps;
  /** Access management, after `attachAccess`. */
  access(): AdminAccess;
  /** Reads a stored secret: the client secret of a chat service of flow 1. */
  secret(name: string): Promise<string>;
}

/** What a new link holds. */
export interface NewLink {
  accountId: string;
  provider: string;
  tenant: string;
  externalId: string;
  displayName: string | null;
  verifiedVia: LinkedIdentity['verifiedVia'];
}

function toLink(row: Selectable<LinkedIdentitiesTable>): LinkedIdentity {
  return {
    id: row.id as LinkId,
    accountId: row.account_id as AccountId,
    provider: row.provider,
    tenant: row.tenant,
    externalId: row.external_id,
    displayName: row.display_name,
    verifiedVia: row.verified_via,
    verifiedAt: row.verified_at.toISOString(),
  };
}

/** A new six-digit code, with leading zeros. */
function newCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

function sessionRequired(actor: Caller): void {
  if (actor.via.kind !== 'session') {
    throw new ZelkovaError('permission_denied', 'Only a caller that signed in with a session can make a link.', {
      reason: 'session_required',
    });
  }
}

function challengeNotFound(): ZelkovaError {
  return new ZelkovaError('not_found', 'The link does not exist or has expired. Ask the bot for a new link.');
}

/** The OpenID Connect nonce of a `state`. The ID token must hold it, so the code belongs to this sign-in. */
function nonceOf(state: string): string {
  return createHash('sha256').update(`nonce:${state}`, 'utf8').digest('base64url');
}

/**
 * Inserts the link and writes its `admin` log entry in the transaction. If the
 * external identity has a link already, the call changes nothing.
 * @returns the account of the stored link, and true if this call created it.
 */
export async function insertLink(deps: IdentityDeps, tx: Transaction, link: NewLink): Promise<{ accountId: string; created: boolean }> {
  const now = deps.clock.now();
  const row = await tx
    .insertInto('linked_identities')
    .values({
      id: deps.ids('lnk'),
      account_id: link.accountId,
      provider: link.provider,
      tenant: link.tenant,
      external_id: link.externalId,
      display_name: link.displayName,
      verified_via: link.verifiedVia,
      verified_at: now,
      created_at: now,
    })
    .onConflict((oc) => oc.columns(['provider', 'tenant', 'external_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (row === undefined) {
    const existing = await tx
      .selectFrom('linked_identities')
      .select('account_id')
      .where('provider', '=', link.provider)
      .where('tenant', '=', link.tenant)
      .where('external_id', '=', link.externalId)
      .executeTakeFirstOrThrow();
    return { accountId: existing.account_id, created: false };
  }
  await deps.logger.writeInTx(tx, {
    kind: 'admin',
    accountId: link.accountId as AccountId,
    outcome: 'ok',
    meta: {
      action: 'link.create',
      target: row.id,
      account: link.accountId,
      provider: link.provider,
      tenant: link.tenant,
      externalId: link.externalId,
      verifiedVia: link.verifiedVia,
      before: 'none',
      after: 'linked',
    },
  });
  return { accountId: link.accountId, created: true };
}

export function createLinks(context: LinksContext): Links {
  const { deps } = context;
  const redirectUri = `${deps.settings.publicUrl}${LINK_CALLBACK_PATH}`;

  /** The discovery document of each chat service. A failed read is not kept, so the next call reads again. */
  const discovered = new Map<string, Promise<ProviderEndpoints>>();
  const endpointsOf = (provider: (typeof deps.settings.linkProviders)[number]): Promise<ProviderEndpoints> => {
    let endpoints = discovered.get(provider.provider);
    if (endpoints === undefined) {
      endpoints = discover(provider);
      discovered.set(provider.provider, endpoints);
      endpoints.catch(() => discovered.delete(provider.provider));
    }
    return endpoints;
  };

  /** Resolves if the actor may act on the links of the account. */
  const mayActFor = async (actor: Caller, accountId: string): Promise<boolean> => {
    if (actor.accountId === accountId) return true;
    const access = context.access();
    const permissions = await access.scope(() => access.effectivePermissions(actor));
    return permissions.has(ACCOUNTS_PERMISSION);
  };

  /**
   * The open challenge of the token, with its registration. A challenge that a
   * different account confirmed is used, so it looks unknown.
   */
  const openChallenge = async (actor: Caller, token: string): Promise<Selectable<LinkChallengesTable> & { provider: string }> => {
    sessionRequired(actor);
    if (typeof token !== 'string' || token === '') throw challengeNotFound();
    const row = await deps.store.db
      .selectFrom('link_challenges')
      .innerJoin('adapter_registrations', 'adapter_registrations.id', 'link_challenges.adapter_id')
      .selectAll('link_challenges')
      .select('adapter_registrations.provider')
      .where('link_challenges.token_hash', '=', hashToken(token))
      .where('link_challenges.expires_at', '>', deps.clock.now())
      .where('adapter_registrations.status', '=', 'active')
      .executeTakeFirst();
    if (row === undefined || (row.account_id !== null && row.account_id !== actor.accountId)) throw challengeNotFound();
    return row;
  };

  return {
    providers() {
      return deps.settings.linkProviders.map((entry) => entry.provider);
    },

    async startFromWeb(actor, provider) {
      sessionRequired(actor);
      const setting = deps.settings.linkProviders.find((entry) => entry.provider === provider);
      if (setting === undefined) {
        throw new ZelkovaError('invalid_input', 'The chat service is not in identity.linkProviders.', { field: 'provider' });
      }
      const endpoints = await endpointsOf(setting);
      // A missing client secret fails here, before the person signs in to the chat service.
      await context.secret(setting.clientSecret);
      const state = newToken();
      const expiresAt = new Date(deps.clock.now().getTime() + LINK_STATE_TTL_MS);
      await deps.store.db
        .insertInto('link_states')
        .values({
          state_hash: hashToken(state),
          account_id: actor.accountId,
          provider: setting.provider,
          expires_at: expiresAt,
          created_at: deps.clock.now(),
        })
        .execute();
      const url = new URL(endpoints.authorizationEndpoint);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: setting.clientId,
        scope: 'openid profile',
        redirect_uri: redirectUri,
        state,
        nonce: nonceOf(state),
      }).toString();
      return { url: url.toString(), expiresAt: expiresAt.toISOString() };
    },

    async completeFromWeb(actor, state, code) {
      sessionRequired(actor);
      if (typeof state !== 'string' || state === '' || typeof code !== 'string' || code === '') {
        throw new ZelkovaError('invalid_input', 'The callback needs a state and a code.', { field: 'state' });
      }
      // The delete uses the state once. A state of a different account looks unknown and stays.
      const row = await deps.store.db
        .deleteFrom('link_states')
        .where('state_hash', '=', hashToken(state))
        .where('account_id', '=', actor.accountId)
        .returningAll()
        .executeTakeFirst();
      const setting = deps.settings.linkProviders.find((entry) => entry.provider === row?.provider);
      if (row === undefined || row.expires_at <= deps.clock.now() || setting === undefined) {
        throw new ZelkovaError('not_found', 'The sign-in to the chat service does not exist or has expired. Start the link again.');
      }
      const account = await exchange(setting, await endpointsOf(setting), {
        code,
        redirectUri,
        clientSecret: await context.secret(setting.clientSecret),
        nonce: nonceOf(state),
        now: deps.clock.now(),
      });
      const chatAccount = { provider: setting.provider, tenant: account.tenant, externalId: account.externalId };
      return deps.store.transaction(async (tx) => {
        const stored = await insertLink(deps, tx, {
          accountId: actor.accountId,
          ...chatAccount,
          displayName: account.displayName?.slice(0, ADAPTER_TEXT_MAX) ?? null,
          verifiedVia: 'oauth',
        });
        if (stored.accountId !== actor.accountId) {
          throw new ZelkovaError('conflict', 'This chat account has a link to a different account.', { reason: 'linked_elsewhere' });
        }
        // The person started this link, so it ends the block of the automatic link, as a link with a code does.
        await tx
          .deleteFrom('link_blocks')
          .where('provider', '=', chatAccount.provider)
          .where('tenant', '=', chatAccount.tenant)
          .where('external_id', '=', chatAccount.externalId)
          .execute();
        const link = await tx
          .selectFrom('linked_identities')
          .selectAll()
          .where('provider', '=', chatAccount.provider)
          .where('tenant', '=', chatAccount.tenant)
          .where('external_id', '=', chatAccount.externalId)
          .executeTakeFirstOrThrow();
        return toLink(link);
      });
    },

    async startFromChannel(adapterId, platformUserId, displayName) {
      if (typeof platformUserId !== 'string' || platformUserId === '' || platformUserId.length > ADAPTER_TEXT_MAX) {
        throw new ZelkovaError('invalid_input', `The platform user ID must have 1 to ${ADAPTER_TEXT_MAX} characters.`, {
          field: 'platformUserId',
        });
      }
      if (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > ADAPTER_TEXT_MAX)) {
        throw new ZelkovaError('invalid_input', `The display name must have at most ${ADAPTER_TEXT_MAX} characters.`, {
          field: 'displayName',
        });
      }
      const registration = await deps.store.db
        .selectFrom('adapter_registrations')
        .select('id')
        .where('id', '=', typeof adapterId === 'string' ? adapterId : '')
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (registration === undefined) {
        throw new ZelkovaError('not_found', 'The adapter registration does not exist.', { adapterId });
      }
      const token = newToken();
      const expiresAt = new Date(deps.clock.now().getTime() + deps.settings.linkChallengeTtlMs);
      await deps.store.transaction(async (tx) => {
        // One open challenge for each platform user, so the wrong codes count against one challenge.
        await tx
          .deleteFrom('link_challenges')
          .where('adapter_id', '=', registration.id)
          .where('platform_user_id', '=', platformUserId)
          .execute();
        await tx
          .insertInto('link_challenges')
          .values({
            token_hash: hashToken(token),
            adapter_id: registration.id,
            platform_user_id: platformUserId,
            display_name: displayName ?? null,
            expires_at: expiresAt,
            created_at: deps.clock.now(),
          })
          .execute();
      });
      return { url: `${deps.settings.publicUrl}${LINK_PATH}${token}`, expiresAt: expiresAt.toISOString() };
    },

    async confirmFromChannel(adapterId, platformUserId, code) {
      if (typeof adapterId !== 'string' || typeof platformUserId !== 'string' || typeof code !== 'string') return 'no-match';
      if (!CODE_PATTERN.test(code)) return 'no-match';
      return deps.store.transaction(async (tx) => {
        const row = await tx
          .selectFrom('link_challenges')
          .selectAll()
          .where('adapter_id', '=', adapterId)
          .where('platform_user_id', '=', platformUserId)
          .where('expires_at', '>', deps.clock.now())
          .where('code_hash', 'is not', null)
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined || row.code_hash === null || row.account_id === null) return 'no-match';
        const registration = await tx
          .selectFrom('adapter_registrations')
          .select(['provider', 'tenant'])
          .where('id', '=', adapterId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        if (registration === undefined) return 'no-match';

        if (!timingSafeEqual(Buffer.from(row.code_hash), hashToken(code))) {
          const attempts = row.attempts + 1;
          if (attempts >= LINK_CODE_MAX_ATTEMPTS) {
            await tx.deleteFrom('link_challenges').where('token_hash', '=', row.token_hash).execute();
          } else {
            await tx.updateTable('link_challenges').set({ attempts }).where('token_hash', '=', row.token_hash).execute();
          }
          return 'no-match';
        }

        const stored = await insertLink(deps, tx, {
          accountId: row.account_id,
          provider: registration.provider,
          tenant: registration.tenant,
          externalId: platformUserId,
          displayName: row.display_name,
          verifiedVia: 'channel-code',
        });
        // The rollback keeps the challenge and the link of the other account as they are.
        if (stored.accountId !== row.account_id) {
          throw new ZelkovaError('conflict', 'This chat account has a link to a different account.', { reason: 'linked_elsewhere' });
        }
        await tx.deleteFrom('link_challenges').where('token_hash', '=', row.token_hash).execute();
        // The person started this link, so it ends the block of the automatic link.
        await tx
          .deleteFrom('link_blocks')
          .where('provider', '=', registration.provider)
          .where('tenant', '=', registration.tenant)
          .where('external_id', '=', platformUserId)
          .execute();
        return 'linked';
      });
    },

    async challenge(actor, token) {
      const row = await openChallenge(actor, token);
      return { provider: row.provider, displayName: row.display_name, expiresAt: row.expires_at.toISOString() };
    },

    async confirmOnWeb(actor, token) {
      const row = await openChallenge(actor, token);
      const code = newCode();
      // The condition on account_id refuses a confirm of a different account at the same moment.
      const updated = await deps.store.db
        .updateTable('link_challenges')
        .set({ account_id: actor.accountId, code_hash: hashToken(code) })
        .where('token_hash', '=', row.token_hash)
        .where((eb) => eb.or([eb('account_id', 'is', null), eb('account_id', '=', actor.accountId)]))
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n) throw challengeNotFound();
      return { code, expiresAt: row.expires_at.toISOString() };
    },

    async list(actor, accountId) {
      if (!(await mayActFor(actor, accountId))) {
        const access = context.access();
        await access.scope(() => access.require(actor, [ACCOUNTS_PERMISSION], { attempt: 'links.list' }));
      }
      const rows = await deps.store.db
        .selectFrom('linked_identities')
        .selectAll()
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return rows.map(toLink);
    },

    async remove(actor, linkId) {
      const notFound = (): never => {
        throw new ZelkovaError('not_found', 'The link does not exist.', { linkId });
      };
      if (typeof linkId !== 'string' || !hasIdPrefix(linkId, 'lnk')) notFound();
      const target = await deps.store.db.selectFrom('linked_identities').select('account_id').where('id', '=', linkId).executeTakeFirst();
      // A link of a different account looks unknown, so the caller learns nothing about it.
      if (target === undefined || !(await mayActFor(actor, target.account_id))) notFound();
      await deps.store.transaction(async (tx) => {
        const row = await tx.deleteFrom('linked_identities').where('id', '=', linkId).returningAll().executeTakeFirst();
        if (row === undefined) notFound();
        const link = row as Selectable<LinkedIdentitiesTable>;
        // The block stops the automatic link by email from a new link of this chat account.
        await tx
          .insertInto('link_blocks')
          .values({
            provider: link.provider,
            tenant: link.tenant,
            external_id: link.external_id,
            display_name: link.display_name,
            account_id: link.account_id,
            blocked_by: actor.accountId,
            created_at: deps.clock.now(),
          })
          .onConflict((oc) => oc.columns(['provider', 'tenant', 'external_id']).doNothing())
          .execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: {
            action: 'link.remove',
            target: linkId,
            account: link.account_id,
            provider: link.provider,
            tenant: link.tenant,
            externalId: link.external_id,
            before: 'linked',
            after: 'none',
          },
        });
      });
    },

    async listBlocks(actor, query) {
      const limit = query?.limit ?? LINK_BLOCK_LIMIT_DEFAULT;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > LINK_BLOCK_LIMIT_MAX) {
        throw new ZelkovaError('invalid_input', `The limit must be a whole number from 1 to ${LINK_BLOCK_LIMIT_MAX}.`, { field: 'limit' });
      }
      const after = query?.cursor === undefined ? undefined : decodeBlockCursor(query.cursor);
      const access = context.access();
      await access.scope(() => access.require(actor, [ACCOUNTS_PERMISSION], { attempt: 'links.listBlocks' }));

      let select = deps.store.db
        .selectFrom('link_blocks')
        .innerJoin('accounts as blocker', 'blocker.id', 'link_blocks.blocked_by')
        .leftJoin('accounts as owner', 'owner.id', 'link_blocks.account_id')
        .selectAll('link_blocks')
        .select([
          'blocker.display_name as blocker_name',
          'blocker.email as blocker_email',
          'owner.display_name as owner_name',
          'owner.email as owner_email',
        ]);
      // The removal writes created_at from the clock, in milliseconds, so the time of the cursor is exact.
      if (after !== undefined) {
        const [createdAt, provider, tenant, externalId] = after;
        select = select.where((eb) =>
          eb(
            eb.refTuple('link_blocks.created_at', 'link_blocks.provider', 'link_blocks.tenant', 'link_blocks.external_id'),
            '<',
            eb.tuple(new Date(createdAt), provider, tenant, externalId),
          ),
        );
      }
      const rows = await select
        .orderBy('link_blocks.created_at', 'desc')
        .orderBy('link_blocks.provider', 'desc')
        .orderBy('link_blocks.tenant', 'desc')
        .orderBy('link_blocks.external_id', 'desc')
        .limit(limit + 1)
        .execute();
      const page = rows.slice(0, limit);
      const items = page.map(
        (row): LinkBlock => ({
          provider: row.provider,
          tenant: row.tenant,
          externalId: row.external_id,
          displayName: row.display_name,
          account:
            row.account_id === null || row.owner_name === null
              ? null
              : { id: row.account_id as AccountId, displayName: row.owner_name, email: row.owner_email },
          blockedBy: { id: row.blocked_by as AccountId, displayName: row.blocker_name, email: row.blocker_email },
          createdAt: row.created_at.toISOString(),
        }),
      );
      const last = page[page.length - 1];
      return rows.length > limit && last !== undefined
        ? { items, next: encodeBlockCursor([last.created_at.toISOString(), last.provider, last.tenant, last.external_id]) }
        : { items };
    },

    async unblock(actor, chatAccount) {
      const access = context.access();
      await access.scope(() => access.require(actor, [ACCOUNTS_PERMISSION], { attempt: 'links.unblock' }));
      const { provider, tenant, externalId } = chatAccount ?? {};
      if (typeof provider !== 'string' || typeof tenant !== 'string' || typeof externalId !== 'string') {
        throw new ZelkovaError('invalid_input', 'The chat account needs a provider, a tenant and an external ID.', { field: 'chatAccount' });
      }
      await deps.store.transaction(async (tx) => {
        const row = await tx
          .deleteFrom('link_blocks')
          .where('provider', '=', provider)
          .where('tenant', '=', tenant)
          .where('external_id', '=', externalId)
          .returning('external_id')
          .executeTakeFirst();
        // A chat account without a block is no change, so no entry.
        if (row === undefined) return;
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'link.unblock', provider, tenant, externalId, before: 'blocked', after: 'none' },
        });
      });
    },
  };
}
