import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import type { AccountId, AdapterRegistrationId, Caller, GrantId, LinkId } from '../../src/contracts/index.js';
import { LINK_CODE_MAX_ATTEMPTS, identityContribution } from '../../src/identity/index.js';
import { runRetention } from '../../src/store/index.js';
import { PUBLIC_URL, newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { PASSWORD, attachAccess } from './support/oauth.js';

// Identity: the link of a chat account from the chat service, with a code or by email.

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

interface Harness extends IdentityHarness {
  clock: StepClock;
  /** The owner Alice, in a session. */
  alice: Caller;
  /** The member Bob, in a session. */
  bob: Caller;
  adapterId: AdapterRegistrationId;
  credential: string;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function session(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

async function open(options: { autoLinkByEmail?: boolean } = {}): Promise<Harness> {
  const clock = stepClock();
  const h = await newIdentityHarness({ clock });
  await attachAccess(h);
  const owner = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(owner.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  const alice = session(owner.account.id);
  const invited = await h.identity.admin.invite(alice, { email: 'bob@example.com', displayName: 'Bob' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(invited.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  const { registration, credential } = await h.identity.admin.registerAdapter(alice, {
    name: 'slack-main',
    provider: 'slack',
    tenant: 'T1',
    ...options,
  });
  harness = { ...h, clock, alice, bob: session(invited.account.id), adapterId: registration.id, credential };
  return harness;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string, params: unknown[] = []): Promise<any[]> {
  return (await h.pg.query(query, params)).rows;
}

function linkTokenOf(url: string): string {
  expect(url.startsWith(`${PUBLIC_URL}/link/`)).toBe(true);
  return url.slice(`${PUBLIC_URL}/link/`.length);
}

/** Flow 2 up to the code: the bot starts a challenge for the platform user, and the person confirms it on the web. */
async function confirmed(h: Harness, person: Caller, user = 'U1'): Promise<{ token: string; code: string }> {
  const { url } = await h.identity.links.startFromChannel(h.adapterId, user, 'alice.slack');
  const token = linkTokenOf(url);
  const { code } = await h.identity.links.confirmOnWeb(person, token);
  return { token, code };
}

/** A six-digit code that differs from the code. */
function wrong(code: string): string {
  return code === '000000' ? '000001' : '000000';
}

describe('the link from a chat channel', () => {
  it('gives a link URL that is valid for 15 minutes, and stores only the hash of its token', async () => {
    const h = await open();
    const { url, expiresAt } = await h.identity.links.startFromChannel(h.adapterId, 'U1', 'alice.slack');
    const token = linkTokenOf(url);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(expiresAt).getTime()).toBe(h.clock.now().getTime() + 15 * MINUTE_MS);
    const [row] = await rows(h, 'select token_hash, account_id, code_hash from link_challenges');
    expect(Buffer.from(row.token_hash).toString('hex')).toBe(createHash('sha256').update(token).digest('hex'));
    expect(row).toMatchObject({ account_id: null, code_hash: null });
    expect(await h.identity.links.challenge(h.alice, token)).toEqual({ provider: 'slack', displayName: 'alice.slack', expiresAt });
  });

  it('refuses an unknown or revoked registration with not_found', async () => {
    const h = await open();
    await expect(h.identity.links.startFromChannel('uad_unknown' as AdapterRegistrationId, 'U1')).rejects.toMatchObject({
      code: 'not_found',
    });
    await h.identity.admin.revokeAdapter(h.alice, h.adapterId);
    await expect(h.identity.links.startFromChannel(h.adapterId, 'U1')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('acceptance 8: a correct code from a different platform user gives no-match, and no link exists', async () => {
    const h = await open();
    const { code } = await confirmed(h, h.alice, 'U1');
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U2', code)).toBe('no-match');
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
    // The code of a different platform user does not count against the challenge.
    expect(await rows(h, 'select attempts from link_challenges')).toEqual([{ attempts: 0 }]);
  });

  it('acceptance 9: the correct code from the same platform user links it with channel-code, and writes an admin entry', async () => {
    const h = await open();
    const { code } = await confirmed(h, h.alice, 'U1');
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('linked');
    const links = await h.identity.links.list(h.alice, h.alice.accountId);
    expect(links).toEqual([
      expect.objectContaining({
        accountId: h.alice.accountId,
        provider: 'slack',
        tenant: 'T1',
        externalId: 'U1',
        displayName: 'alice.slack',
        verifiedVia: 'channel-code',
      }),
    ]);
    expect(await rows(h, 'select token_hash from link_challenges')).toEqual([]);
    expect(await h.identity.authenticate.adapter(h.credential, 'U1')).toMatchObject({ accountId: h.alice.accountId });
    await h.logger.flush();
    const entries = await rows(h, `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'link.create'`);
    expect(entries).toEqual([
      {
        account_id: h.alice.accountId,
        meta: expect.objectContaining({ target: links[0]!.id, account: h.alice.accountId, externalId: 'U1', verifiedVia: 'channel-code' }),
      },
    ]);
  });

  it('acceptance 10: five wrong codes delete the challenge, and the right code then gives no-match', async () => {
    const h = await open();
    const { code } = await confirmed(h, h.alice, 'U1');
    for (let i = 1; i < LINK_CODE_MAX_ATTEMPTS; i += 1) {
      expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', wrong(code))).toBe('no-match');
      expect(await rows(h, 'select attempts from link_challenges')).toEqual([{ attempts: i }]);
    }
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', wrong(code))).toBe('no-match');
    expect(await rows(h, 'select token_hash from link_challenges')).toEqual([]);
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('no-match');
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
  });

  it('acceptance 12: a link of a chat account that Alice holds gives conflict for Bob, and her link does not change', async () => {
    const h = await open();
    const first = await confirmed(h, h.alice, 'U1');
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', first.code)).toBe('linked');
    const before = await rows(h, 'select * from linked_identities');
    const second = await confirmed(h, h.bob, 'U1');
    const refused = h.identity.links.confirmFromChannel(h.adapterId, 'U1', second.code);
    await expect(refused).rejects.toMatchObject({ code: 'conflict' });
    const error = await refused.catch((e: Error) => e);
    expect(JSON.stringify(error)).not.toContain(h.alice.accountId);
    expect(String((error as Error).message)).not.toContain(h.alice.accountId);
    expect(await rows(h, 'select * from linked_identities')).toEqual(before);
  });

  it('gives not_found for an expired link URL, and for a URL that a different account confirmed', async () => {
    const h = await open();
    const { token } = await confirmed(h, h.alice, 'U1');
    await expect(h.identity.links.challenge(h.bob, token)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.links.confirmOnWeb(h.bob, token)).rejects.toMatchObject({ code: 'not_found' });
    // The same person can open the page again and get a new code.
    await expect(h.identity.links.confirmOnWeb(h.alice, token)).resolves.toMatchObject({ code: expect.stringMatching(/^\d{6}$/) });

    const { url } = await h.identity.links.startFromChannel(h.adapterId, 'U2');
    h.clock.advance(15 * MINUTE_MS);
    await expect(h.identity.links.challenge(h.alice, linkTokenOf(url))).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.links.confirmOnWeb(h.alice, linkTokenOf(url))).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.links.challenge(h.alice, 'unknown')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('gives not_found for a used link URL, and no-match for its code after the link', async () => {
    const h = await open();
    const { token, code } = await confirmed(h, h.alice, 'U1');
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('linked');
    await expect(h.identity.links.challenge(h.alice, token)).rejects.toMatchObject({ code: 'not_found' });
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('no-match');
  });

  it('gives no-match for an expired code, and a new URL replaces the old one', async () => {
    const h = await open();
    const old = await confirmed(h, h.alice, 'U1');
    const { url } = await h.identity.links.startFromChannel(h.adapterId, 'U1');
    await expect(h.identity.links.challenge(h.alice, old.token)).rejects.toMatchObject({ code: 'not_found' });
    const { code } = await h.identity.links.confirmOnWeb(h.alice, linkTokenOf(url));
    h.clock.advance(15 * MINUTE_MS);
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('no-match');
  });

  it('needs a session to read or confirm a challenge', async () => {
    const h = await open();
    const { url } = await h.identity.links.startFromChannel(h.adapterId, 'U1');
    const byGrant: Caller = { ...h.alice, via: { kind: 'grant', grantId: 'grant_x' as GrantId, clientName: 'x' } };
    await expect(h.identity.links.challenge(byGrant, linkTokenOf(url))).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'session_required' },
    });
    await expect(h.identity.links.confirmOnWeb(byGrant, linkTokenOf(url))).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('acceptance 17: the link token and the code appear in no table, log entry or later response', async () => {
    const h = await open();
    const { token, code } = await confirmed(h, h.alice, 'U1');
    const read = await h.identity.links.challenge(h.alice, token);
    // While the challenge is open, it holds only the hash of the code.
    const [challenge] = await rows(h, "select code_hash, t::text as row from link_challenges t");
    expect(Buffer.from(challenge.code_hash).toString('hex')).toBe(createHash('sha256').update(code).digest('hex'));
    expect(challenge.row).not.toContain(code);
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('linked');
    const listed = await h.identity.links.list(h.alice, h.alice.accountId);
    await h.logger.flush();
    const tables = await rows(h, "select table_name from information_schema.tables where table_schema = 'public'");
    expect(JSON.stringify([read, listed])).not.toContain(token);
    for (const line of h.lines) expect(line).not.toContain(token);
    for (const { table_name } of tables) {
      for (const { row } of await rows(h, `select t::text as row from "${table_name}" t`)) expect(row).not.toContain(token);
    }
    for (const line of h.lines) expect(line).not.toMatch(new RegExp(`"${code}"`));
    for (const { meta } of await rows(h, 'select meta from logs')) expect(JSON.stringify(meta ?? {})).not.toContain(code);
  });

  it('deletes a link challenge one day after it expires', async () => {
    const h = await open();
    const { expiresAt } = await h.identity.links.startFromChannel(h.adapterId, 'U1');
    const [row] = await rows(h, 'select purge_after from link_challenges');
    expect(row.purge_after.getTime()).toBe(new Date(expiresAt).getTime() + DAY_MS);
    const retain = (now: Date) =>
      runRetention({
        db: h.store.db,
        contributions: [identityContribution],
        batchSize: 1_000,
        maxRuntimeMs: 60_000,
        clock: { ...stepClock(now), now: () => now },
        out: () => {},
      });
    await retain(new Date(row.purge_after.getTime() - MINUTE_MS));
    expect(await rows(h, 'select token_hash from link_challenges')).toHaveLength(1);
    const result = await retain(new Date(row.purge_after.getTime() + MINUTE_MS));
    expect(result.targets.find((t) => t.table === 'link_challenges')).toMatchObject({ deleted: 1 });
    expect(await rows(h, 'select token_hash from link_challenges')).toEqual([]);
  });
});

describe('the automatic link by email', () => {
  it('acceptance 11: gives not_linked without autoLinkByEmail, and links on that request with the flag', async () => {
    const off = await open();
    await expect(off.identity.authenticate.adapter(off.credential, 'U1', { verifiedEmail: 'bob@example.com' })).rejects.toMatchObject({
      code: 'unauthenticated',
      details: { reason: 'not_linked' },
    });
    expect(await rows(off, 'select id from linked_identities')).toEqual([]);
    await off.close();
    harness = undefined;

    const h = await open({ autoLinkByEmail: true });
    const caller = await h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: ' Bob@Example.com ' });
    expect(caller).toMatchObject({ accountId: h.bob.accountId, via: { kind: 'adapter', platformUserId: 'U1' } });
    expect(await h.identity.links.list(h.bob, h.bob.accountId)).toEqual([
      expect.objectContaining({ externalId: 'U1', tenant: 'T1', verifiedVia: 'email-policy', displayName: null }),
    ]);
    // The second request reads the link and needs no email.
    expect(await h.identity.authenticate.adapter(h.credential, 'U1')).toMatchObject({ accountId: h.bob.accountId });
    await h.logger.flush();
    const entries = await rows(h, `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'link.create'`);
    expect(entries).toEqual([{ account_id: h.bob.accountId, meta: expect.objectContaining({ verifiedVia: 'email-policy' }) }]);
  });

  it('does not link the platform user again by email after a removal, because the removal stores a block', async () => {
    const h = await open({ autoLinkByEmail: true });
    await h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: 'bob@example.com' });
    const [link] = await h.identity.links.list(h.bob, h.bob.accountId);
    await h.identity.links.remove(h.bob, link!.id);
    await expect(h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: 'bob@example.com' })).rejects.toMatchObject({
      code: 'unauthenticated',
      details: { reason: 'not_linked' },
    });
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
    expect(await rows(h, 'select provider, tenant, external_id, blocked_by from link_blocks')).toEqual([
      { provider: 'slack', tenant: 'T1', external_id: 'U1', blocked_by: h.bob.accountId },
    ]);
    // The block is for one chat account. A different platform user still links by email.
    await expect(h.identity.authenticate.adapter(h.credential, 'U2', { verifiedEmail: 'alice@example.com' })).resolves.toMatchObject({
      accountId: h.alice.accountId,
    });
  });

  it('links a blocked platform user with the code, and that link removes the block', async () => {
    const h = await open({ autoLinkByEmail: true });
    await h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: 'bob@example.com' });
    const [link] = await h.identity.links.list(h.bob, h.bob.accountId);
    await h.identity.links.remove(h.bob, link!.id);
    const { code } = await confirmed(h, h.bob, 'U1');
    expect(await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code)).toBe('linked');
    expect(await rows(h, 'select external_id from link_blocks')).toEqual([]);
    expect(await h.identity.authenticate.adapter(h.credential, 'U1')).toMatchObject({ accountId: h.bob.accountId });
  });

  it('lets an administrator with zelkova:accounts remove a block, and the next message with the email links again', async () => {
    const h = await open({ autoLinkByEmail: true });
    await h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: 'bob@example.com' });
    const [link] = await h.identity.links.list(h.bob, h.bob.accountId);
    await h.identity.links.remove(h.bob, link!.id);
    await expect(h.identity.links.unblock(h.bob, link!)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await rows(h, 'select external_id from link_blocks')).toHaveLength(1);

    await h.identity.links.unblock(h.alice, { provider: 'slack', tenant: 'T1', externalId: 'U1' });
    expect(await rows(h, 'select external_id from link_blocks')).toEqual([]);
    // A chat account without a block is no change, so the second call writes no entry.
    await h.identity.links.unblock(h.alice, { provider: 'slack', tenant: 'T1', externalId: 'U1' });
    await expect(h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: 'bob@example.com' })).resolves.toMatchObject({
      accountId: h.bob.accountId,
    });
    await h.logger.flush();
    const entries = await rows(h, `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'link.unblock'`);
    expect(entries).toEqual([
      { account_id: h.alice.accountId, meta: expect.objectContaining({ provider: 'slack', tenant: 'T1', externalId: 'U1' }) },
    ]);
  });

  it('gives not_linked for an email with no active person account', async () => {
    const h = await open({ autoLinkByEmail: true });
    await h.identity.admin.invite(h.alice, { email: 'carol@example.com', displayName: 'Carol' });
    for (const email of ['nobody@example.com', 'carol@example.com', '']) {
      await expect(h.identity.authenticate.adapter(h.credential, 'U1', { verifiedEmail: email }), email).rejects.toMatchObject({
        details: { reason: 'not_linked' },
      });
    }
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
  });
});

describe('list and remove', () => {
  it('lets a person remove their own link, writes an admin entry, and the next adapter request gives not_linked', async () => {
    const h = await open();
    const { code } = await confirmed(h, h.bob, 'U1');
    await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code);
    const [link] = await h.identity.links.list(h.bob, h.bob.accountId);
    await h.identity.links.remove(h.bob, link!.id);
    expect(await h.identity.links.list(h.bob, h.bob.accountId)).toEqual([]);
    await expect(h.identity.authenticate.adapter(h.credential, 'U1')).rejects.toMatchObject({ details: { reason: 'not_linked' } });
    await h.logger.flush();
    const entries = await rows(h, `select account_id, meta from logs where kind = 'admin' and meta->>'action' = 'link.remove'`);
    expect(entries).toEqual([{ account_id: h.bob.accountId, meta: expect.objectContaining({ target: link!.id, account: h.bob.accountId }) }]);
  });

  it('lets an administrator with zelkova:accounts list and remove the links of any account, and nobody else', async () => {
    const h = await open();
    const { code } = await confirmed(h, h.alice, 'U1');
    await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code);
    const [link] = await h.identity.links.list(h.alice, h.alice.accountId);
    await expect(h.identity.links.list(h.bob, h.alice.accountId)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(h.identity.links.remove(h.bob, link!.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.identity.links.remove(h.bob, 'lnk_unknown' as LinkId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await h.identity.links.list(h.alice, h.alice.accountId)).toHaveLength(1);

    const second = await confirmed(h, h.bob, 'U2');
    await h.identity.links.confirmFromChannel(h.adapterId, 'U2', second.code);
    const [bobs] = await h.identity.links.list(h.alice, h.bob.accountId);
    await h.identity.links.remove(h.alice, bobs!.id);
    expect(await h.identity.links.list(h.bob, h.bob.accountId)).toEqual([]);
  });
});

describe('the list of blocks', () => {
  it('lists each block, the newest first, with the chat account name, the account of the link and who blocked it', async () => {
    const h = await open();
    const { code } = await confirmed(h, h.bob, 'U1');
    await h.identity.links.confirmFromChannel(h.adapterId, 'U1', code);
    const [link] = await h.identity.links.list(h.bob, h.bob.accountId);
    await h.identity.links.remove(h.alice, link!.id);
    // A block from before the migration of #510 has no name and no account.
    h.clock.advance(MINUTE_MS);
    await rows(h, `insert into link_blocks (provider, tenant, external_id, blocked_by, created_at) values ('slack', 'T1', 'U-old', $1, $2)`, [
      h.bob.accountId,
      h.clock.now(),
    ]);

    const page = await h.identity.links.listBlocks(h.alice);
    expect(page).toEqual({
      items: [
        {
          provider: 'slack',
          tenant: 'T1',
          externalId: 'U-old',
          displayName: null,
          account: null,
          blockedBy: { id: h.bob.accountId, displayName: 'Bob', email: 'bob@example.com' },
          createdAt: h.clock.now().toISOString(),
        },
        {
          provider: 'slack',
          tenant: 'T1',
          externalId: 'U1',
          displayName: 'alice.slack',
          account: { id: h.bob.accountId, displayName: 'Bob', email: 'bob@example.com' },
          blockedBy: { id: h.alice.accountId, displayName: 'Alice', email: 'alice@example.com' },
          createdAt: new Date(h.clock.now().getTime() - MINUTE_MS).toISOString(),
        },
      ],
    });
  });

  it('gives each block once across the pages, also for blocks with the same time', async () => {
    const h = await open();
    const same = h.clock.now();
    for (const user of ['U1', 'U2', 'U3']) {
      await rows(h, `insert into link_blocks (provider, tenant, external_id, blocked_by, created_at) values ('slack', 'T1', $1, $2, $3)`, [
        user,
        h.alice.accountId,
        same,
      ]);
    }
    await rows(h, `insert into link_blocks (provider, tenant, external_id, blocked_by, created_at) values ('slack', 'T1', 'U0', $1, $2)`, [
      h.alice.accountId,
      new Date(same.getTime() + MINUTE_MS),
    ]);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.identity.links.listBlocks(h.alice, { limit: 2, ...(cursor !== undefined ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((item) => item.externalId));
      cursor = page.next;
    } while (cursor !== undefined);
    expect(seen).toEqual(['U0', 'U3', 'U2', 'U1']);
  });

  it('needs zelkova:accounts, and refuses a bad cursor and a bad limit', async () => {
    const h = await open();
    await expect(h.identity.links.listBlocks(h.bob)).rejects.toMatchObject({ code: 'permission_denied' });
    // The permission check comes first, so a member with a bad cursor also gets permission_denied.
    await expect(h.identity.links.listBlocks(h.bob, { cursor: 'x' })).rejects.toMatchObject({ code: 'permission_denied' });
    for (const cursor of ['x', Buffer.from('["a","b","c","d"]').toString('base64url'), Buffer.from('[1,2,3,4]').toString('base64url')]) {
      await expect(h.identity.links.listBlocks(h.alice, { cursor }), cursor).rejects.toMatchObject({
        code: 'invalid_input',
        details: { field: 'cursor' },
      });
    }
    for (const limit of [0, 201, 1.5]) {
      await expect(h.identity.links.listBlocks(h.alice, { limit }), String(limit)).rejects.toMatchObject({
        code: 'invalid_input',
        details: { field: 'limit' },
      });
    }
  });
});
