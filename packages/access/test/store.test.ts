import { randomBytes } from 'node:crypto';

import { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId } from '@zelkovajs/contracts';
import { createIdentity, identityContribution } from '@zelkovajs/identity';
import type { IdentityModule } from '@zelkovajs/identity';
import { createLogger, loggerContribution } from '@zelkovajs/logger';
import type { RunningLogger } from '@zelkovajs/logger';
import { envMasterKeyProvider, migrate, openSystemStore } from '@zelkovajs/store';
import type { Crypto, Database, OpenSystemStore, StoreOptions } from '@zelkovajs/store';

// The testing module (issue #23) will own the PGlite connection and these helpers.
// Until then, the access tests read them from the store and identity tests.
import { cookiesOf, send, tokenOf, PUBLIC_URL } from '../../identity/test/support/harness.js';
import { newPglite, pgliteConnection } from '../../store/test/support/pglite.js';
import { accessContribution, createAccess, defineRoles } from '../src/index.js';
import type { RunningAccess } from '../src/index.js';
import { declared, fakeBinding, rejection } from './support/fakes.js';

const noCrypto: Crypto = {
  encrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
  decrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
};

const roles = defineRoles({ 'sales-analyst': ['crm:read'] });
const declaredPermissions = declared({ 'crm:read': ['operation:crm.findAccounts'] });

let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
});

interface Harness {
  pg: Awaited<ReturnType<typeof newPglite>>;
  store: OpenSystemStore;
  logger: RunningLogger;
  identity: IdentityModule;
  access: RunningAccess;
  crm: ReturnType<typeof fakeBinding>;
  owner: AccountId;
}

/**
 * A migrated embedded database, the store, the logger, identity and access management.
 * The owner Alice is active. The secret `connection.crm-db` exists before access starts.
 */
async function newHarness(): Promise<Harness> {
  const pg = await newPglite();
  const crm = fakeBinding('crm-db');
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    contributions: [loggerContribution, identityContribution, accessContribution([crm])],
    nodeEnv: 'test',
    out: () => {},
  };
  const migrateDb = new Kysely<Database>({ dialect: storeOptions.connection.createDialect() });
  const migrateLogger = createLogger({ store: { db: migrateDb, crypto: noCrypto }, out: () => {} });
  await migrate({ ...storeOptions, logger: migrateLogger });
  await migrateLogger.close();
  await migrateDb.destroy();

  const store = await openSystemStore(storeOptions);
  const logger = createLogger({ store, out: () => {} });
  store.attachLogger(logger);
  const identity = await createIdentity({ store, logger, settings: { publicUrl: PUBLIC_URL } });

  const { account, inviteUrl } = await identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const accepted = await send(identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, {
    body: { password: 'correct horse battery' },
  });
  expect(accepted.status).toBe(200);
  await store.secrets.put('connection.crm-db', 'connection', 'postgres://crm', account.id);

  const access = await createAccess({
    roles,
    declared: declaredPermissions,
    identity: identity.roles,
    logger,
    secrets: store.secrets,
    bindings: [crm],
    out: () => {},
  });
  close = async () => {
    await access.close();
    await logger.close();
    await store.close();
    await pg.close();
  };
  // The session check of identity runs here, so the test reads a real `Caller`.
  const caller = await identity.authenticate.session(new Headers({ cookie: cookiesOf(accepted) }));
  expect(caller?.accountId).toBe(account.id);
  return { pg, store, logger, identity, access, crm, owner: account.id };
}

describe('access management on the system store', () => {
  it('reads the roles of a session caller through identity, and writes access.denied to the logs table', async () => {
    const h = await newHarness();
    const alice = { accountId: h.owner, accountKind: 'person', via: { kind: 'session' } } as const;

    await h.access.scope(() => h.access.require(alice, ['zelkova:admins']));
    const denied = await h.access.scope(() =>
      rejection(h.access.operation(alice, { context: 'crm', operation: 'findAccounts', requires: ['crm:read'], adapters: ['crm-db'] }, async () => 1)),
    );
    expect(denied.code).toBe('permission_denied');

    await h.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'sales-analyst', $1)`, [h.owner]);
    const result = await h.access.scope(() =>
      h.access.operation(
        alice,
        { context: 'crm', operation: 'findAccounts', requires: ['crm:read'], adapters: ['crm-db'] },
        async (adapters) => adapters.get<{ adapter: string }>('crm-db').adapter,
      ),
    );
    expect(result).toBe('crm-db');
    expect(h.crm.opened).toEqual(['postgres://crm']);

    await h.logger.flush();
    const logs = await h.pg.query<{ kind: string; account_id: string; name: string; error_code: string; meta: unknown }>(
      `select kind, account_id, name, error_code, meta from logs where kind = 'access.denied'`,
    );
    expect(logs.rows).toEqual([
      {
        kind: 'access.denied',
        account_id: h.owner,
        name: 'operation:crm.findAccounts',
        error_code: 'permission_denied',
        meta: { missing: 'crm:read', via: 'session' },
      },
    ]);
  });

  it('keeps the store from a deletion of a credential that a binding uses', async () => {
    const h = await newHarness();
    const error = await rejection(h.store.secrets.delete('connection.crm-db', h.owner));
    expect(error.code).toBe('conflict');
    expect(error.details).toMatchObject({ usedBy: ['adapter:crm-db'] });
  });
});
