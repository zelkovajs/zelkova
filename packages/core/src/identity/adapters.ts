import type { Selectable } from 'kysely';

import { ADAPTERS_PERMISSION, NAME_PATTERN, ZelkovaError, hasIdPrefix } from '../contracts/index.js';
import type { AccountId, AdapterRegistrationId } from '../contracts/index.js';

import { requireOf } from './admin.js';
import type { AdminContext } from './admin.js';
import { GRANT_USE_INTERVAL_MS } from './bearer.js';
import type { AdapterRegistrationsTable } from './database.js';
import type { IdentityDeps } from './deps.js';
import { suspendedError } from './engine/better-auth.js';
import { normalizeEmail } from './accounts.js';
import { insertLink } from './links.js';
import { hashToken, newToken } from './tokens.js';
import type { AdapterRegistration, Authenticator, IdentityAdmin, IdentityModule } from './types.js';

// SPECS.md, section Identity: chat service adapter registrations, `Authenticator.adapter` and
// `Authenticator.adapterOnly`.

// The core contracts own the permission, because the console reads it.
export { ADAPTERS_PERMISSION };

/** The prefix of each chat service adapter credential. The web server reads it to choose the check. */
export const ADAPTER_CREDENTIAL_PREFIX = 'zka_';
/** A successful check changes `last_used_at` of a registration at most once in this time. */
export const ADAPTER_USE_INTERVAL_MS = GRANT_USE_INTERVAL_MS;
/** The most characters of a tenant and of a platform user ID. */
export const ADAPTER_TEXT_MAX = 256;

/** The methods of `IdentityAdmin` that this file builds. */
export type AdapterAdminMethod = 'registerAdapter' | 'rotateAdapterCredential' | 'revokeAdapter' | 'listAdapters';

function invalid(field: string, message: string): never {
  throw new ZelkovaError('invalid_input', message, { field });
}

function badCredential(): ZelkovaError {
  return new ZelkovaError('unauthenticated', 'The adapter credential is not valid.');
}

function toRegistration(row: Selectable<AdapterRegistrationsTable>): AdapterRegistration {
  return {
    id: row.id as AdapterRegistrationId,
    name: row.name,
    provider: row.provider,
    tenant: row.tenant,
    autoLinkByEmail: row.auto_link_by_email,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

/** A new credential: `zka_` and 32 random bytes in base64url. */
function newCredential(): string {
  return `${ADAPTER_CREDENTIAL_PREFIX}${newToken()}`;
}

function notFound(id: unknown): ZelkovaError {
  return new ZelkovaError('not_found', 'The adapter registration does not exist.', { adapterId: id });
}

/**
 * `Authenticator.adapter`, `Authenticator.adapterOnly` and `IdentityModule.localAdapterCredential`.
 * The credentials of the local adapters are in memory only: the hash of each one, with its registration ID.
 */
export function createAdapterAuth(deps: IdentityDeps): Pick<Authenticator, 'adapter' | 'adapterOnly'> & Pick<IdentityModule, 'localAdapterCredential'> {
  const local = new Map<string, string>();

  /** The active registration of the credential. Each call reads it, so a rotation or a revoke applies at once. */
  const registrationOf = async (credential: string): Promise<Selectable<AdapterRegistrationsTable>> => {
    if (typeof credential !== 'string' || !credential.startsWith(ADAPTER_CREDENTIAL_PREFIX)) throw badCredential();
    const hash = hashToken(credential);
    const id = local.get(hash.toString('hex'));
    const row = await deps.store.db
      .selectFrom('adapter_registrations')
      .selectAll()
      .where(id === undefined ? 'credential_hash' : 'id', '=', id ?? hash)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (row === undefined) throw badCredential();
    return row;
  };

  // The condition keeps the writes to one a minute for each registration.
  const used = async (id: string): Promise<void> => {
    const now = deps.clock.now();
    await deps.store.db
      .updateTable('adapter_registrations')
      .set({ last_used_at: now })
      .where('id', '=', id)
      .where((eb) =>
        eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<=', new Date(now.getTime() - ADAPTER_USE_INTERVAL_MS))]),
      )
      .execute();
  };

  /**
   * Flow 3 of "Linking a channel account": the automatic link by email. The account
   * email is unique, so at most one active person account matches.
   */
  const linkByEmail = async (
    registration: Selectable<AdapterRegistrationsTable>,
    platformUserId: string,
    verifiedEmail: unknown,
  ): Promise<{ account_id: string } | undefined> => {
    if (!registration.auto_link_by_email || typeof verifiedEmail !== 'string') return undefined;
    const email = normalizeEmail(verifiedEmail);
    if (email === '') return undefined;
    const account = await deps.store.db
      .selectFrom('accounts')
      .select('id')
      .where('email', '=', email)
      .where('kind', '=', 'person')
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (account === undefined) return undefined;
    // A request at the same moment can link the platform user first. Its link then wins.
    return deps.store.transaction(async (tx) => {
      // A removed link blocks the automatic link of that chat account (issue #454).
      const blocked = await tx
        .selectFrom('link_blocks')
        .select('external_id')
        .where('provider', '=', registration.provider)
        .where('tenant', '=', registration.tenant)
        .where('external_id', '=', platformUserId)
        .executeTakeFirst();
      if (blocked !== undefined) return undefined;
      const stored = await insertLink(deps, tx, {
        accountId: account.id,
        provider: registration.provider,
        tenant: registration.tenant,
        externalId: platformUserId,
        displayName: null,
        verifiedVia: 'email-policy',
      });
      return { account_id: stored.accountId };
    });
  };

  return {
    async adapter(credential, platformUserId, hints) {
      if (typeof platformUserId !== 'string' || platformUserId === '' || platformUserId.length > ADAPTER_TEXT_MAX) {
        invalid('platformUserId', `The platform user ID must have 1 to ${ADAPTER_TEXT_MAX} characters.`);
      }
      const registration = await registrationOf(credential);
      const link =
        (await deps.store.db
          .selectFrom('linked_identities')
          .select('account_id')
          .where('provider', '=', registration.provider)
          .where('tenant', '=', registration.tenant)
          .where('external_id', '=', platformUserId)
          .executeTakeFirst()) ?? (await linkByEmail(registration, platformUserId, hints?.verifiedEmail));
      if (link === undefined) {
        throw new ZelkovaError('unauthenticated', 'The platform user has no link to an account.', { reason: 'not_linked' });
      }
      const account = await deps.store.db
        .selectFrom('accounts')
        .select(['kind', 'status'])
        .where('id', '=', link.account_id)
        .executeTakeFirst();
      if (account === undefined || account.status === 'invited') {
        throw new ZelkovaError('unauthenticated', 'The link has no active account.', { reason: 'not_active' });
      }
      if (account.status === 'suspended') throw suspendedError();
      await used(registration.id);
      return {
        accountId: link.account_id as AccountId,
        accountKind: account.kind,
        via: { kind: 'adapter', adapterId: registration.id as AdapterRegistrationId, platformUserId },
      };
    },

    async adapterOnly(credential) {
      const registration = await registrationOf(credential);
      await used(registration.id);
      return toRegistration(registration);
    },

    async localAdapterCredential(name) {
      const row = await deps.store.db
        .selectFrom('adapter_registrations')
        .selectAll()
        .where('name', '=', name)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (row === undefined) throw new ZelkovaError('not_found', 'No active adapter registration has this name.', { name });
      const credential = newCredential();
      for (const [hash, id] of local) if (id === row.id) local.delete(hash);
      local.set(hashToken(credential).toString('hex'), row.id);
      return { registration: toRegistration(row), credential };
    },
  };
}

/**
 * The adapter methods of `IdentityAdmin`. Each method checks `zelkova:adapters` first.
 * Then one transaction makes the change and writes the `admin` entry. No entry holds
 * a credential.
 */
export function createAdapterAdmin(context: AdminContext): Pick<IdentityAdmin, AdapterAdminMethod> {
  const { deps } = context;

  return {
    async registerAdapter(actor, input) {
      const name = input?.name;
      const provider = input?.provider;
      const tenant = input?.tenant ?? '';
      const autoLinkByEmail = input?.autoLinkByEmail ?? false;
      if (typeof name !== 'string' || !NAME_PATTERN.test(name)) invalid('name', `The name must match ${NAME_PATTERN}.`);
      if (typeof provider !== 'string' || !NAME_PATTERN.test(provider)) {
        invalid('provider', `The provider must match ${NAME_PATTERN}.`);
      }
      if (typeof tenant !== 'string' || tenant.length > ADAPTER_TEXT_MAX) {
        invalid('tenant', `The tenant must have at most ${ADAPTER_TEXT_MAX} characters.`);
      }
      if (typeof autoLinkByEmail !== 'boolean') invalid('autoLinkByEmail', 'The field autoLinkByEmail is not a boolean.');
      await requireOf(context, actor, [ADAPTERS_PERMISSION], 'admin.registerAdapter');

      const credential = newCredential();
      return deps.store.transaction(async (tx) => {
        const row = await tx
          .insertInto('adapter_registrations')
          .values({
            id: deps.ids('uad'),
            name,
            provider,
            tenant,
            credential_hash: hashToken(credential),
            auto_link_by_email: autoLinkByEmail,
            status: 'active',
            created_by: actor.accountId,
            created_at: deps.clock.now(),
          })
          .onConflict((oc) => oc.column('name').doNothing())
          .returningAll()
          .executeTakeFirst();
        if (row === undefined) {
          throw new ZelkovaError('conflict', 'A different adapter registration has this name.', { reason: 'name_in_use' });
        }
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'adapter.register', target: row.id, name, provider, tenant, before: 'none', after: 'active' },
        });
        return { registration: toRegistration(row), credential };
      });
    },

    async rotateAdapterCredential(actor, id) {
      await requireOf(context, actor, [ADAPTERS_PERMISSION], 'admin.rotateAdapterCredential');
      if (typeof id !== 'string' || !hasIdPrefix(id, 'uad')) throw notFound(id);
      const credential = newCredential();
      await deps.store.transaction(async (tx) => {
        const row = await tx.selectFrom('adapter_registrations').select('status').where('id', '=', id).forUpdate().executeTakeFirst();
        if (row === undefined) throw notFound(id);
        if (row.status === 'revoked') {
          throw new ZelkovaError('conflict', 'The adapter registration is revoked. Register a new adapter.', { reason: 'revoked' });
        }
        await tx.updateTable('adapter_registrations').set({ credential_hash: hashToken(credential) }).where('id', '=', id).execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'adapter.rotate', target: id, before: 'active', after: 'active' },
        });
      });
      return { credential };
    },

    async revokeAdapter(actor, id) {
      await requireOf(context, actor, [ADAPTERS_PERMISSION], 'admin.revokeAdapter');
      if (typeof id !== 'string' || !hasIdPrefix(id, 'uad')) throw notFound(id);
      await deps.store.transaction(async (tx) => {
        const row = await tx.selectFrom('adapter_registrations').select('status').where('id', '=', id).forUpdate().executeTakeFirst();
        if (row === undefined) throw notFound(id);
        // A revoked registration is no change, so no entry.
        if (row.status === 'revoked') return;
        await tx
          .updateTable('adapter_registrations')
          .set({ status: 'revoked', revoked_at: deps.clock.now() })
          .where('id', '=', id)
          .execute();
        await deps.logger.writeInTx(tx, {
          kind: 'admin',
          accountId: actor.accountId,
          outcome: 'ok',
          meta: { action: 'adapter.revoke', target: id, before: 'active', after: 'revoked' },
        });
      });
    },

    async listAdapters(actor) {
      await requireOf(context, actor, [ADAPTERS_PERMISSION], 'admin.listAdapters');
      const rows = await deps.store.db
        .selectFrom('adapter_registrations')
        .selectAll()
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return rows.map(toRegistration);
    },
  };
}
