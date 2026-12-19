import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId, AdapterRegistrationId, Caller, GrantId } from '../../src/contracts/index.js';
import { ADAPTER_USE_INTERVAL_MS, identityContribution } from '../../src/identity/index.js';
import { runRetention } from '../../src/store/index.js';
import { newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { PASSWORD, attachAccess } from './support/oauth.js';

// SPECS.md, section Identity: chat service adapter registrations, `Authenticator.adapter` and
// `Authenticator.adapterOnly`.

const DAY_MS = 24 * 60 * 60 * 1_000;

interface Harness extends IdentityHarness {
  clock: StepClock;
  /** The owner Alice, in a session. */
  alice: Caller;
  /** The member Bob, in a session. */
  bob: Caller;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function session(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

async function open(): Promise<Harness> {
  const clock = stepClock();
  const h = await newIdentityHarness({ clock });
  await attachAccess(h);
  const owner = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(owner.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  const alice = session(owner.account.id);
  const invited = await h.identity.admin.invite(alice, { email: 'bob@example.com', displayName: 'Bob' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(invited.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  harness = { ...h, clock, alice, bob: session(invited.account.id) };
  return harness;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string, params: unknown[] = []): Promise<any[]> {
  return (await h.pg.query(query, params)).rows;
}

/** Links the platform user to the account. The link flows of a later issue write these rows. */
async function link(h: IdentityHarness, accountId: AccountId, externalId: string, tenant = 'T1'): Promise<void> {
  await h.pg.query(
    `insert into linked_identities (id, account_id, provider, tenant, external_id, verified_via, verified_at)
     values ($1, $2, 'slack', $3, $4, 'channel-code', now())`,
    [`lnk_${externalId}`, accountId, tenant, externalId],
  );
}

async function slack(h: Harness, name = 'slack-main'): Promise<{ id: AdapterRegistrationId; credential: string }> {
  const { registration, credential } = await h.identity.admin.registerAdapter(h.alice, { name, provider: 'slack', tenant: 'T1' });
  return { id: registration.id, credential };
}

describe('registerAdapter', () => {
  it('returns a zka_ credential once, stores only its SHA-256, and writes an admin entry', async () => {
    const h = await open();
    const { registration, credential } = await h.identity.admin.registerAdapter(h.alice, {
      name: 'slack-main',
      provider: 'slack',
      tenant: 'T1',
    });
    expect(credential).toMatch(/^zka_[A-Za-z0-9_-]{43}$/);
    expect(registration).toMatchObject({
      name: 'slack-main',
      provider: 'slack',
      tenant: 'T1',
      autoLinkByEmail: false,
      status: 'active',
      lastUsedAt: null,
    });
    const [row] = await rows(h, 'select credential_hash, created_by from adapter_registrations where id = $1', [registration.id]);
    expect(Buffer.from(row.credential_hash).toString('hex')).toBe(createHash('sha256').update(credential).digest('hex'));
    expect(row.created_by).toBe(h.alice.accountId);
    const entries = await rows(h, `select meta from logs where kind = 'admin' and meta->>'action' = 'adapter.register'`);
    expect(entries.map((e) => e.meta)).toEqual([
      expect.objectContaining({ target: registration.id, name: 'slack-main', provider: 'slack', tenant: 'T1' }),
    ]);
    expect(await h.identity.admin.listAdapters(h.alice)).toEqual([registration]);
  });

  it('needs zelkova:adapters in a session, also for an owner', async () => {
    const h = await open();
    await expect(h.identity.admin.registerAdapter(h.bob, { name: 'slack-main', provider: 'slack' })).rejects.toMatchObject({
      code: 'permission_denied',
    });
    const ownerByGrant: Caller = { ...h.alice, via: { kind: 'grant', grantId: 'grant_x' as GrantId, clientName: 'x' } };
    await expect(h.identity.admin.registerAdapter(ownerByGrant, { name: 'slack-main', provider: 'slack' })).rejects.toMatchObject({
      code: 'permission_denied',
    });
    await expect(h.identity.admin.listAdapters(h.bob)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await rows(h, 'select id from adapter_registrations')).toEqual([]);
  });

  it('refuses a bad name or provider, and a name that a revoked registration holds', async () => {
    const h = await open();
    for (const input of [
      { name: 'Slack Main', provider: 'slack' },
      { name: 'slack-main', provider: '' },
      { name: 'slack-main', provider: 'slack', tenant: 'x'.repeat(257) },
    ]) {
      await expect(h.identity.admin.registerAdapter(h.alice, input), JSON.stringify(input)).rejects.toMatchObject({ code: 'invalid_input' });
    }
    const { id } = await slack(h);
    await h.identity.admin.revokeAdapter(h.alice, id);
    await expect(slack(h)).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('Authenticator.adapter', () => {
  it('gives an adapter caller with the account of the link', async () => {
    const h = await open();
    const { id, credential } = await slack(h);
    await link(h, h.bob.accountId, 'U1');
    expect(await h.identity.authenticate.adapter(credential, 'U1')).toEqual({
      accountId: h.bob.accountId,
      accountKind: 'person',
      via: { kind: 'adapter', adapterId: id, platformUserId: 'U1' },
    });
  });

  it('refuses a platform user without a link with not_linked, also a link in a different tenant', async () => {
    const h = await open();
    const { credential } = await slack(h);
    await link(h, h.bob.accountId, 'U1', 'T2');
    for (const user of ['U1', 'U2']) {
      await expect(h.identity.authenticate.adapter(credential, user)).rejects.toMatchObject({
        code: 'unauthenticated',
        details: { reason: 'not_linked' },
      });
    }
  });

  it('refuses an unknown credential, a credential without the prefix and a bad platform user ID', async () => {
    const h = await open();
    const { credential } = await slack(h);
    await link(h, h.bob.accountId, 'U1');
    for (const bad of ['zka_unknown', credential.slice(4)]) {
      await expect(h.identity.authenticate.adapter(bad, 'U1')).rejects.toMatchObject({ code: 'unauthenticated' });
    }
    for (const user of ['', 'U'.repeat(257)]) {
      await expect(h.identity.authenticate.adapter(credential, user)).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('refuses the old credential at once after a rotation, and each credential after a revoke', async () => {
    const h = await open();
    const { id, credential } = await slack(h);
    await link(h, h.bob.accountId, 'U1');
    const rotated = await h.identity.admin.rotateAdapterCredential(h.alice, id);
    expect(rotated.credential).toMatch(/^zka_/);
    await expect(h.identity.authenticate.adapter(credential, 'U1')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.authenticate.adapter(rotated.credential, 'U1')).resolves.toMatchObject({ accountId: h.bob.accountId });

    await h.identity.admin.revokeAdapter(h.alice, id);
    await expect(h.identity.authenticate.adapter(rotated.credential, 'U1')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.authenticate.adapterOnly(rotated.credential)).rejects.toMatchObject({ code: 'unauthenticated' });
    // A second revoke changes nothing. A rotation of a revoked registration is a conflict.
    await h.identity.admin.revokeAdapter(h.alice, id);
    await expect(h.identity.admin.rotateAdapterCredential(h.alice, id)).rejects.toMatchObject({ code: 'conflict' });
    const actions = await rows(h, `select meta->>'action' as action from logs where kind = 'admin' and meta->>'target' = $1 order by id`, [id]);
    expect(actions.map((a) => a.action)).toEqual(['adapter.register', 'adapter.rotate', 'adapter.revoke']);
    const [row] = await rows(h, 'select status, revoked_at from adapter_registrations where id = $1', [id]);
    expect(row.status).toBe('revoked');
    expect(row.revoked_at).not.toBeNull();
  });

  it('gives not_found for an unknown registration', async () => {
    const h = await open();
    for (const id of ['uad_unknown', 'acc_x']) {
      await expect(h.identity.admin.rotateAdapterCredential(h.alice, id as AdapterRegistrationId)).rejects.toMatchObject({ code: 'not_found' });
      await expect(h.identity.admin.revokeAdapter(h.alice, id as AdapterRegistrationId)).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('refuses a suspended account with suspended, and an invited account with unauthenticated', async () => {
    const h = await open();
    const { credential } = await slack(h);
    await link(h, h.bob.accountId, 'U1');
    await h.identity.admin.suspend(h.alice, h.bob.accountId, 'left the team');
    await expect(h.identity.authenticate.adapter(credential, 'U1')).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'suspended' },
    });
    await h.identity.admin.reactivate(h.alice, h.bob.accountId);
    await expect(h.identity.authenticate.adapter(credential, 'U1')).resolves.toMatchObject({ accountId: h.bob.accountId });

    const carol = await h.identity.admin.invite(h.alice, { email: 'carol@example.com', displayName: 'Carol' });
    await link(h, carol.account.id, 'U3');
    await expect(h.identity.authenticate.adapter(credential, 'U3')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('sets last_used_at of the registration at most once a minute', async () => {
    const h = await open();
    const { id, credential } = await slack(h);
    await link(h, h.bob.accountId, 'U1');
    const lastUsed = async (): Promise<number | null> =>
      ((await rows(h, 'select last_used_at from adapter_registrations where id = $1', [id]))[0].last_used_at as Date | null)?.getTime() ?? null;
    await h.identity.authenticate.adapter(credential, 'U1');
    const first = await lastUsed();
    expect(first).toBe(h.clock.now().getTime());
    h.clock.advance(ADAPTER_USE_INTERVAL_MS - 1_000);
    await h.identity.authenticate.adapterOnly(credential);
    expect(await lastUsed()).toBe(first);
    h.clock.advance(1_000);
    await h.identity.authenticate.adapterOnly(credential);
    expect(await lastUsed()).toBe(h.clock.now().getTime());
  });
});

describe('Authenticator.adapterOnly', () => {
  it('gives the registration of the credential, without a platform user', async () => {
    const h = await open();
    const { id, credential } = await slack(h);
    await expect(h.identity.authenticate.adapterOnly(credential)).resolves.toMatchObject({ id, name: 'slack-main', status: 'active' });
    await expect(h.identity.authenticate.adapterOnly('zka_unknown')).rejects.toMatchObject({ code: 'unauthenticated' });
  });
});

describe('IdentityModule.localAdapterCredential', () => {
  it('gives a credential in memory that replaces the last one, keeps the stored one, and stops at a revoke', async () => {
    const h = await open();
    const { id, credential } = await slack(h);
    await expect(h.identity.localAdapterCredential('slack-unknown')).rejects.toMatchObject({ code: 'not_found' });
    const first = await h.identity.localAdapterCredential('slack-main');
    expect(first.registration).toMatchObject({ id, autoLinkByEmail: false });
    await expect(h.identity.authenticate.adapterOnly(first.credential)).resolves.toMatchObject({ id });
    const second = await h.identity.localAdapterCredential('slack-main');
    await expect(h.identity.authenticate.adapterOnly(first.credential)).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.authenticate.adapterOnly(second.credential)).resolves.toMatchObject({ id });
    await expect(h.identity.authenticate.adapterOnly(credential)).resolves.toMatchObject({ id });
    await h.identity.admin.revokeAdapter(h.alice, id);
    await expect(h.identity.authenticate.adapterOnly(second.credential)).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(h.identity.localAdapterCredential('slack-main')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('the adapter credential', () => {
  it('acceptance 17: appears in no table, log entry or later response after it is first returned', async () => {
    const h = await open();
    const { id, credential } = await slack(h);
    const rotated = await h.identity.admin.rotateAdapterCredential(h.alice, id);
    await link(h, h.bob.accountId, 'U1');
    await h.identity.authenticate.adapter(rotated.credential, 'U1');
    const listed = await h.identity.admin.listAdapters(h.alice);
    const only = await h.identity.authenticate.adapterOnly(rotated.credential);
    await h.logger.flush();
    const tables = await rows(h, "select table_name from information_schema.tables where table_schema = 'public'");
    for (const secret of [credential, rotated.credential]) {
      const value = secret.slice(4);
      expect(JSON.stringify([listed, only])).not.toContain(value);
      for (const line of h.lines) expect(line).not.toContain(value);
      for (const { table_name } of tables) {
        for (const { row } of await rows(h, `select t::text as row from "${table_name}" t`)) expect(row).not.toContain(value);
      }
    }
  });

  it('deletes a revoked registration one year after revoked_at, and keeps an active one', async () => {
    const h = await open();
    const { id } = await slack(h);
    await slack(h, 'slack-other');
    await h.identity.admin.revokeAdapter(h.alice, id);
    const [revoked] = await rows(h, 'select revoked_at, purge_after from adapter_registrations where id = $1', [id]);
    const yearLater = new Date(revoked.revoked_at);
    yearLater.setUTCFullYear(yearLater.getUTCFullYear() + 1);
    expect(revoked.purge_after.getTime()).toBe(yearLater.getTime());

    const retain = (now: Date) =>
      runRetention({
        db: h.store.db,
        contributions: [identityContribution],
        batchSize: 1_000,
        maxRuntimeMs: 60_000,
        clock: { ...stepClock(now), now: () => now },
        out: () => {},
      });
    await retain(new Date(yearLater.getTime() - DAY_MS));
    expect(await rows(h, 'select id from adapter_registrations')).toHaveLength(2);
    const result = await retain(new Date(yearLater.getTime() + 60_000));
    expect(result.targets.find((t) => t.table === 'adapter_registrations')).toMatchObject({ deleted: 1 });
    expect(await rows(h, 'select name from adapter_registrations')).toEqual([{ name: 'slack-other' }]);
  });
});
