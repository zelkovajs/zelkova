import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { putSecret } from '../support/secrets.js';

import type { AccountId, Caller } from '../../src/contracts/index.js';
import { LINK_CALLBACK_PATH, identityContributionFor, resolveIdentitySettings } from '../../src/identity/index.js';
import type { LinkProviderInput, LinkProviderName } from '../../src/identity/index.js';
import { PUBLIC_URL, newIdentityHarness, send, stepClock, tokenOf } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { PASSWORD, attachAccess } from './support/oauth.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, startFakeOidcProvider } from './support/oidc.js';
import type { FakeOidcProvider } from './support/oidc.js';

// SPECS.md, section Identity, part 4: "Linking a channel account", flow 1. A fake
// provider answers as the Slack sign-in, the Discord sign-in or a generic OpenID
// Connect provider does.

const MINUTE_MS = 60_000;
const SECRET_NAME = 'identity.link.slack';

interface Harness extends IdentityHarness {
  clock: StepClock;
  provider: FakeOidcProvider;
  /** The chat service of the one entry of `identity.linkProviders`. */
  service: LinkProviderName;
  alice: Caller;
  bob: Caller;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  await harness?.provider.close();
  harness = undefined;
});

function session(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

async function open(service: LinkProviderName = 'slack'): Promise<Harness> {
  const clock = stepClock();
  const provider = await startFakeOidcProvider();
  const linkProviders: LinkProviderInput[] = [{ provider: service, issuer: provider.issuer, clientId: FAKE_CLIENT_ID, clientSecret: SECRET_NAME }];
  const h = await newIdentityHarness({ clock, settings: { linkProviders } });
  await attachAccess(h);
  const owner = await h.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(owner.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  const alice = session(owner.account.id);
  const invited = await h.identity.admin.invite(alice, { email: 'bob@example.com', displayName: 'Bob' });
  expect((await send(h.identity, 'POST', `/auth/invite/${tokenOf(invited.inviteUrl)}`, { body: { password: PASSWORD } })).status).toBe(200);
  await putSecret(h, SECRET_NAME, 'adapter', FAKE_CLIENT_SECRET, alice.accountId);
  harness = { ...h, clock, provider, service, alice, bob: session(invited.account.id) };
  return harness;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: IdentityHarness, query: string, params: unknown[] = []): Promise<any[]> {
  return (await h.pg.query(query, params)).rows;
}

/** Starts the sign-in, and lets the fake provider answer it as a browser does. */
async function signIn(h: Harness, person: Caller): Promise<{ state: string; code: string }> {
  const { url } = await h.identity.links.startFromWeb(person, h.service);
  const response = await fetch(url, { redirect: 'manual' });
  const back = new URL(response.headers.get('location') ?? '');
  expect(`${back.origin}${back.pathname}`).toBe(`${PUBLIC_URL}${LINK_CALLBACK_PATH}`);
  return { state: back.searchParams.get('state') ?? '', code: back.searchParams.get('code') ?? '' };
}

async function link(h: Harness, person: Caller) {
  const { state, code } = await signIn(h, person);
  return h.identity.links.completeFromWeb(person, state, code);
}

describe('the link from Zelkova', () => {
  it('lists the chat services of identity.linkProviders, and none without the setting', async () => {
    const h = await open();
    expect(h.identity.links.providers()).toEqual(['slack']);
    const other = await newIdentityHarness();
    try {
      expect(other.identity.links.providers()).toEqual([]);
      await expect(other.identity.links.startFromWeb(h.alice, 'slack')).rejects.toMatchObject({ code: 'invalid_input' });
    } finally {
      await other.close();
    }
  });

  it('sends the person to the sign-in of the provider, and stores only the hash of the state for 10 minutes', async () => {
    const h = await open();
    const { url, expiresAt } = await h.identity.links.startFromWeb(h.alice, 'slack');
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${h.provider.issuer}/authorize`);
    expect(Object.fromEntries(parsed.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: FAKE_CLIENT_ID,
      scope: 'openid profile',
      redirect_uri: `${PUBLIC_URL}/account/link-callback`,
    });
    const state = parsed.searchParams.get('state') ?? '';
    expect(new Date(expiresAt).getTime()).toBe(h.clock.now().getTime() + 10 * MINUTE_MS);
    const [row] = await rows(h, 'select state_hash, account_id, provider from link_states');
    expect(Buffer.from(row.state_hash).toString('hex')).toBe(createHash('sha256').update(state).digest('hex'));
    expect(row).toMatchObject({ account_id: h.alice.accountId, provider: 'slack' });
  });

  it('links the Slack account with oauth and the team ID as tenant, and writes an admin entry', async () => {
    const h = await open();
    const created = await link(h, h.alice);
    expect(created).toMatchObject({
      accountId: h.alice.accountId,
      provider: 'slack',
      tenant: 'T1',
      externalId: 'U1',
      displayName: 'Alice Slack',
      verifiedVia: 'oauth',
    });
    expect(await h.identity.links.list(h.alice, h.alice.accountId)).toEqual([created]);
    // The client secret comes from the secret store, and the state is used.
    expect(h.provider.tokenRequests[0]).toMatchObject({ client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET });
    expect(await rows(h, 'select state_hash from link_states')).toEqual([]);
    await h.logger.flush();
    const entries = await rows(h, `select meta from logs where kind = 'admin' and meta->>'action' = 'link.create'`);
    expect(entries).toEqual([{ meta: expect.objectContaining({ verifiedVia: 'oauth', tenant: 'T1', externalId: 'U1' }) }]);
  });

  it('creates no link for a wrong, used or expired state, or a state of a different account', async () => {
    const h = await open();
    const first = await signIn(h, h.alice);
    await expect(h.identity.links.completeFromWeb(h.alice, 'wrong-state', first.code)).rejects.toMatchObject({ code: 'not_found' });
    // Bob cannot use the state of Alice, and the state stays for Alice.
    await expect(h.identity.links.completeFromWeb(h.bob, first.state, first.code)).rejects.toMatchObject({ code: 'not_found' });
    await h.identity.links.completeFromWeb(h.alice, first.state, first.code);
    await expect(h.identity.links.completeFromWeb(h.alice, first.state, first.code)).rejects.toMatchObject({ code: 'not_found' });

    h.provider.user = { sub: 'U2', team: 'T1' };
    const late = await signIn(h, h.alice);
    h.clock.advance(10 * MINUTE_MS);
    await expect(h.identity.links.completeFromWeb(h.alice, late.state, late.code)).rejects.toMatchObject({ code: 'not_found' });
    expect((await h.identity.links.list(h.alice, h.alice.accountId)).map((l) => l.externalId)).toEqual(['U1']);
    expect(await rows(h, `select external_id from linked_identities where account_id = $1`, [h.bob.accountId])).toEqual([]);
  });

  it('creates no link for an ID token with a different nonce, or a code that the provider refuses', async () => {
    const h = await open();
    h.provider.claims = { nonce: 'other' };
    await expect(link(h, h.alice)).rejects.toMatchObject({ code: 'invalid_input' });
    h.provider.claims = {};
    const { state } = await signIn(h, h.alice);
    await expect(h.identity.links.completeFromWeb(h.alice, state, 'unknown-code')).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
  });

  it('acceptance 12: a Slack account with a link to Bob gives conflict for Alice, and the link of Bob stays', async () => {
    const h = await open();
    const bobs = await link(h, h.bob);
    const error = await link(h, h.alice).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'conflict', details: { reason: 'linked_elsewhere' } });
    expect((error as Error).message).not.toContain('Bob');
    expect(await h.identity.links.list(h.bob, h.bob.accountId)).toEqual([bobs]);
    expect(await h.identity.links.list(h.alice, h.alice.accountId)).toEqual([]);
    // A second link of the same account changes nothing.
    expect(await link(h, h.bob)).toEqual(bobs);
  });

  it('deletes the block of the chat account, as a link with a code does', async () => {
    const h = await open();
    const created = await link(h, h.alice);
    await h.identity.links.remove(h.alice, created.id);
    expect(await rows(h, 'select external_id from link_blocks')).toEqual([{ external_id: 'U1' }]);
    await link(h, h.alice);
    expect(await rows(h, 'select external_id from link_blocks')).toEqual([]);
  });

  it('needs a session to start or end a link', async () => {
    const h = await open();
    const grant: Caller = { ...h.alice, via: { kind: 'service-credentials' } };
    await expect(h.identity.links.startFromWeb(grant, 'slack')).rejects.toMatchObject({
      code: 'permission_denied',
      details: { reason: 'session_required' },
    });
    const { state, code } = await signIn(h, h.alice);
    await expect(h.identity.links.completeFromWeb(grant, state, code)).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('names the client secret as a secret of identity, so the store refuses to delete it', () => {
    const references = identityContributionFor([{ provider: 'slack', clientSecret: SECRET_NAME }]).secretReferences?.();
    expect(references?.[SECRET_NAME]).toEqual(['identity:link.slack']);
  });

  it('refuses the start when the client secret is not in the secret store', async () => {
    const h = await open();
    // The harness store has the contribution without the link providers, so the delete works.
    await h.store.secrets.delete(SECRET_NAME, h.alice.accountId);
    await expect(h.identity.links.startFromWeb(h.alice, 'slack')).rejects.toMatchObject({ code: 'not_found' });
    expect(await rows(h, 'select state_hash from link_states')).toEqual([]);
  });

  it('gives source_unavailable when the provider does not answer', async () => {
    const h = await open();
    await h.provider.close();
    await expect(h.identity.links.startFromWeb(h.alice, 'slack')).rejects.toMatchObject({ code: 'source_unavailable' });
  });
});

describe('the link from Discord', () => {
  it('sends the person to the Discord sign-in with the scope identify and no nonce', async () => {
    const h = await open('discord');
    const parsed = new URL((await h.identity.links.startFromWeb(h.alice, 'discord')).url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${h.provider.issuer}/oauth2/authorize`);
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      response_type: 'code',
      client_id: FAKE_CLIENT_ID,
      scope: 'identify',
      redirect_uri: `${PUBLIC_URL}/account/link-callback`,
      state: expect.any(String),
    });
  });

  it('links the Discord user ID with no tenant, and takes global_name or else username as the display name', async () => {
    const h = await open('discord');
    h.provider.user = { sub: '80351110224678912', team: 'unused', name: 'Alice Discord', username: 'alice' };
    expect(await link(h, h.alice)).toMatchObject({
      provider: 'discord',
      tenant: '',
      externalId: '80351110224678912',
      displayName: 'Alice Discord',
      verifiedVia: 'oauth',
    });
    expect(h.provider.tokenRequests[0]).toMatchObject({ client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET });
    h.provider.user = { sub: '80351110224678913', team: 'unused', username: 'bob' };
    expect(await link(h, h.bob)).toMatchObject({ externalId: '80351110224678913', tenant: '', displayName: 'bob' });
  });

  it('creates no link for a code that Discord refuses', async () => {
    const h = await open('discord');
    const { state } = await signIn(h, h.alice);
    await expect(h.identity.links.completeFromWeb(h.alice, state, 'unknown-code')).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
  });

  it('gives source_unavailable when Discord does not answer', async () => {
    const h = await open('discord');
    const { state, code } = await signIn(h, h.alice);
    await h.provider.close();
    await expect(h.identity.links.completeFromWeb(h.alice, state, code)).rejects.toMatchObject({ code: 'source_unavailable' });
  });
});

describe('the link from a generic OpenID Connect provider', () => {
  it('links the sub claim with the issuer as tenant, and asks for openid profile with a nonce', async () => {
    const h = await open('oidc');
    const parsed = new URL((await h.identity.links.startFromWeb(h.alice, 'oidc')).url);
    expect(parsed.searchParams.get('scope')).toBe('openid profile');
    expect(parsed.searchParams.get('nonce')).not.toBeNull();
    expect(await link(h, h.alice)).toMatchObject({
      provider: 'oidc',
      tenant: h.provider.issuer,
      externalId: 'U1',
      displayName: 'Alice Slack',
      verifiedVia: 'oauth',
    });
    // The client authenticates with HTTP Basic, so the form holds no client secret.
    expect(h.provider.tokenRequests[0]).toMatchObject({ basic: `${FAKE_CLIENT_ID}:${FAKE_CLIENT_SECRET}` });
    expect(h.provider.tokenRequests[0]).not.toHaveProperty('client_secret');
  });

  it('keeps the trailing slash of an issuer such as https://example.auth0.com/ in the tenant', async () => {
    const h = await open('oidc');
    h.provider.documentIssuer = `${h.provider.issuer}/`;
    expect(await link(h, h.alice)).toMatchObject({ provider: 'oidc', tenant: `${h.provider.issuer}/`, externalId: 'U1' });
  });

  it('creates no link for an ID token of a different issuer', async () => {
    const h = await open('oidc');
    h.provider.claims = { iss: 'https://other.example.com' };
    await expect(link(h, h.alice)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await rows(h, 'select id from linked_identities')).toEqual([]);
  });

  it('refuses a discovery document of a different issuer', async () => {
    const h = await open('oidc');
    h.provider.documentIssuer = 'https://other.example.com';
    await expect(h.identity.links.startFromWeb(h.alice, 'oidc')).rejects.toMatchObject({ code: 'source_unavailable' });
  });
});

describe('identity.linkProviders', () => {
  const entry: LinkProviderInput = { provider: 'slack', clientId: 'client', clientSecret: SECRET_NAME };
  const resolve = (linkProviders: LinkProviderInput[]) => resolveIdentitySettings({ publicUrl: PUBLIC_URL, linkProviders });

  it('gives Slack the issuer https://slack.com and Discord https://discord.com', () => {
    expect(resolve([entry]).linkProviders).toEqual([{ ...entry, issuer: 'https://slack.com' }]);
    expect(resolve([{ ...entry, provider: 'discord' }]).linkProviders[0]?.issuer).toBe('https://discord.com');
  });

  it('refuses an oidc entry without an issuer, and an unknown provider', () => {
    expect(() => resolve([{ ...entry, provider: 'oidc' }])).toThrow(/"oidc" needs an issuer/);
    expect(resolve([{ ...entry, provider: 'oidc', issuer: 'https://id.example.com/' }]).linkProviders[0]?.issuer).toBe(
      'https://id.example.com',
    );
    expect(() => resolve([{ ...entry, provider: 'teams' as LinkProviderName }])).toThrow(/not known/);
  });

  it('refuses a second entry of a provider, an http issuer off the loopback host, and a clientSecret that is not a secret name', () => {
    expect(() => resolve([entry, entry])).toThrow(/more than one time/);
    expect(() => resolve([{ ...entry, issuer: 'http://slack.example.com' }])).toThrow(/https URL/);
    expect(() => resolve([{ ...entry, clientSecret: 'xoxb-Value!' }])).toThrow(/name of a stored secret/);
    expect(resolve([{ ...entry, issuer: 'http://127.0.0.1:9999/' }]).linkProviders[0]?.issuer).toBe('http://127.0.0.1:9999');
  });
});
