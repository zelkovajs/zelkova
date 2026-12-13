import { randomBytes } from 'node:crypto';

import { StorageAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import { Kysely } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { putSecret } from '../support/secrets.js';
import type { AccountId } from '../../src/contracts/index.js';
import { createIdentity, identityContribution } from '../../src/identity/index.js';
import type { IdentityModule } from '../../src/identity/index.js';
import { createLogger, loggerContribution } from '../../src/logger/index.js';
import type { RunningLogger } from '../../src/logger/index.js';
import { envMasterKeyProvider, migrate, openSystemStore } from '../../src/store/index.js';
import type { Database, OpenSystemStore, StoreOptions } from '../../src/store/index.js';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
// The other helpers come from the store and identity tests.
import { cookiesOf, send, tokenOf, PUBLIC_URL } from '../identity/support/harness.js';
import { newPglite, pgliteConnection } from '../../src/testing/pglite.js';
import { noCrypto } from '../store/support/harness.js';
import { accessContribution, createAccess, defineRoles } from '../../src/access/index.js';
import type { ConnectionBinding, OperationRef, RunningAccess } from '../../src/access/index.js';
import { defineAdapters } from '../../src/data/index.js';
import { MemoryStorageAdapter } from '../../src/testing/memory-storage.js';
import type { MemoryStorageConfig } from '../../src/testing/memory-storage.js';
import { declared, fakeBinding, rejection } from './support/fakes.js';
import type { FakeInstance } from './support/fakes.js';

const roles = defineRoles({ 'sales-analyst': ['crm:read', 'reports:read'] });
const declaredPermissions = declared({ 'crm:read': ['operation:crm.findAccounts'], 'reports:read': ['operation:reports.list'] });
const crmFind: OperationRef = { context: 'crm', operation: 'findAccounts', requires: ['crm:read'], adapters: ['crm-db'] };

/** A memory storage that keeps the credential of its `open`. */
@StorageAdapter({ kind: 'credential-memory' })
class CredentialStorage extends MemoryStorageAdapter {
  credential: string | null = null;
  constructor(config: MemoryStorageConfig & { credentials: string }) {
    super(config);
  }
  override async open(credential: string | null): Promise<void> {
    this.credential = credential;
  }
}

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
  secretStore: FakeSecretStore;
  owner: AccountId;
}

interface HarnessOptions {
  /** The value of `connection.crm-db` in the secret store. `null` stores the reference with no value. */
  crmValue?: string | null;
  /** More bindings. Their secrets are not stored. */
  bindings?: readonly ConnectionBinding[];
}

/**
 * A migrated embedded database, the store, the logger, identity and access management.
 * The owner Alice is active. The secret `connection.crm-db` exists before access starts.
 */
async function newHarness(options: HarnessOptions = {}): Promise<Harness> {
  const pg = await newPglite();
  const crm = fakeBinding('crm-db');
  const bindings = [crm, ...(options.bindings ?? [])];
  const secretStore = fakeSecretStore();
  const storeOptions: StoreOptions = {
    connection: pgliteConnection(pg),
    masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
    secretStore,
    contributions: [loggerContribution, identityContribution, accessContribution(bindings)],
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
  // The owner signs in with a password only, so the rule of a second factor is off.
  const identity = await createIdentity({ store, logger, settings: { publicUrl: PUBLIC_URL, requireMfaForAdmins: false } });

  const { account, inviteUrl } = await identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const accepted = await send(identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, {
    body: { password: 'correct horse battery' },
  });
  expect(accepted.status).toBe(200);
  const crmValue = options.crmValue === undefined ? 'postgres://crm' : options.crmValue;
  if (crmValue === null) await store.secrets.put('connection.crm-db', 'connection', { ref: 'vault/connection.crm-db' }, account.id);
  else await putSecret({ store, secretStore }, 'connection.crm-db', 'connection', crmValue, account.id);

  const access = await createAccess({
    roles,
    declared: declaredPermissions,
    identity: identity.roles,
    logger,
    secrets: store.secrets,
    bindings,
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
  return { pg, store, logger, identity, access, crm, secretStore, owner: account.id };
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

  it('acceptance 17: an adapter with no credential value opens after the value appears and a reload, with no restart', async () => {
    const h = await newHarness({ crmValue: null });
    await h.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'sales-analyst', $1)`, [h.owner]);
    const alice = { accountId: h.owner, accountKind: 'person', via: { kind: 'session' } } as const;
    const run = () => h.access.scope(() => h.access.operation(alice, crmFind, async (adapters) => adapters.get<FakeInstance>('crm-db').credential));

    expect(h.access.connections()[0]).toMatchObject({ adapter: 'crm-db', status: 'unavailable' });
    expect((await rejection(run())).code).toBe('source_unavailable');

    h.secretStore.set('vault/connection.crm-db', 'postgres://crm');
    expect(await h.store.secrets.reload(h.owner)).toEqual(['connection.crm-db']);
    await vi.waitFor(() => expect(h.access.connections()[0]?.status).toBe('available'));
    expect(await run()).toBe('postgres://crm');
    expect(h.crm.opened).toEqual(['postgres://crm']);
  });

  it('opens a storage adapter with the new credential after a put, and closes the old instance', async () => {
    const files = defineAdapters({ files: configureAdapter(CredentialStorage, { credentials: 'files' }) }).bindings();
    const h = await newHarness({ bindings: files });
    expect(h.access.connections().find((c) => c.adapter === 'files')).toMatchObject({ kind: 'credential-memory', status: 'unavailable' });

    const alice = { accountId: h.owner, accountKind: 'person', via: { kind: 'session' } } as const;
    await h.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'sales-analyst', $1)`, [h.owner]);
    const list: OperationRef = { context: 'reports', operation: 'list', requires: ['reports:read'], adapters: ['files'] };
    const storage = () => h.access.scope(() => h.access.operation(alice, list, async (adapters) => adapters.get<CredentialStorage>('files')));

    await putSecret(h, 'connection.files', 'connection', 'token-1', h.owner);
    await vi.waitFor(() => expect(h.access.connections().find((c) => c.adapter === 'files')?.status).toBe('available'));
    const first = await storage();
    expect(first.credential).toBe('token-1');

    const close = vi.spyOn(first, 'close');
    await putSecret(h, 'connection.files', 'connection', 'token-2', h.owner);
    await vi.waitFor(async () => expect((await storage()).credential).toBe('token-2'));
    // No operation holds the old instance, so it closes at once.
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
});
