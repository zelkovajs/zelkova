import { randomUUID } from 'node:crypto';

import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import type { KyselyPlugin } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import type { IdentityDeps } from '../../src/identity/deps.js';
import { KEY_RELOAD_INTERVAL_MS, createAccessTokenCheck } from '../../src/identity/engine/access-token.js';
import { PUBLIC_URL, newIdentityHarness, stepClock } from './support/harness.js';
import type { IdentityHarness, StepClock } from './support/harness.js';
import { ISSUER, MCP } from './support/oauth.js';

// Issue #362: a token with an unknown key ID reloads `auth_jwks` at most once in
// `KEY_RELOAD_INTERVAL_MS`.

let harness: IdentityHarness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

interface Setup {
  h: IdentityHarness;
  clock: StepClock;
  check: ReturnType<typeof createAccessTokenCheck>;
  /** The number of queries of the check on the store. */
  queries(): number;
}

async function open(): Promise<Setup> {
  const clock = stepClock();
  const h = await newIdentityHarness({ clock });
  harness = h;
  let count = 0;
  // The check reads only `auth_jwks`, so each query of this Kysely instance is a key query.
  const counter: KyselyPlugin = {
    transformQuery: (args) => {
      count += 1;
      return args.node;
    },
    transformResult: (args) => Promise.resolve(args.result),
  };
  const deps = {
    store: { db: h.store.db.withPlugin(counter) } as unknown as IdentityDeps['store'],
    clock,
    settings: { publicUrl: PUBLIC_URL } as IdentityDeps['settings'],
  };
  return { h, clock, check: createAccessTokenCheck(deps), queries: () => count };
}

interface Signer {
  kid: string;
  privateKey: CryptoKey;
}

/** Writes a new EdDSA key to `auth_jwks`. The private key stays in the test. */
async function addKey(h: IdentityHarness): Promise<Signer> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const kid = randomUUID();
  await h.pg.query('insert into auth_jwks (id, public_key, private_key, created_at, alg) values ($1, $2, $3, now(), $4)', [
    kid,
    JSON.stringify(await exportJWK(publicKey)),
    'not used',
    'EdDSA',
  ]);
  return { kid, privateKey };
}

/** An access token for the MCP resource. The expiry comes from the test clock. */
function sign(signer: Signer, clock: StepClock): Promise<string> {
  const now = Math.floor(clock.now().getTime() / 1000);
  return new SignJWT({ azp: 'client' })
    .setProtectedHeader({ alg: 'EdDSA', kid: signer.kid })
    .setIssuer(ISSUER)
    .setAudience(MCP)
    .setSubject('account')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(signer.privateKey);
}

/** A token with a random key ID. The table holds no key for it. */
function randomKid(token: string): string {
  const [header, payload, signature] = token.split('.') as [string, string, string];
  const changed = { ...(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as object), kid: randomUUID() };
  return `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${payload}.${signature}`;
}

describe('the key reload of the access-token check', () => {
  it('reads the keys at most once in the interval for many unknown key IDs', async () => {
    const { h, clock, check, queries } = await open();
    const signer = await addKey(h);
    const token = await sign(signer, clock);
    await expect(check.verify(token, MCP)).resolves.toEqual({ subject: 'account', clientId: 'client' });
    expect(queries()).toBe(1);

    // The first unknown key ID after the interval reloads once. The others do not reload.
    clock.advance(KEY_RELOAD_INTERVAL_MS);
    const results = await Promise.all(Array.from({ length: 20 }, () => check.verify(randomKid(token), MCP)));
    for (let i = 0; i < 20; i += 1) results.push(await check.verify(randomKid(token), MCP));
    expect(results.every((r) => r === null)).toBe(true);
    expect(queries()).toBe(2);

    clock.advance(KEY_RELOAD_INTERVAL_MS - 1);
    await expect(check.verify(randomKid(token), MCP)).resolves.toBeNull();
    expect(queries()).toBe(2);

    // A known key ID needs no query.
    await expect(check.verify(token, MCP)).resolves.not.toBeNull();
    expect(queries()).toBe(2);
  });

  it('accepts a key that the table gets later, after the interval', async () => {
    const { h, clock, check, queries } = await open();
    const first = await addKey(h);
    await expect(check.verify(await sign(first, clock), MCP)).resolves.not.toBeNull();

    const later = await addKey(h);
    const token = await sign(later, clock);
    await expect(check.verify(token, MCP)).resolves.toBeNull();
    expect(queries()).toBe(1);

    clock.advance(KEY_RELOAD_INTERVAL_MS);
    await expect(check.verify(token, MCP)).resolves.toEqual({ subject: 'account', clientId: 'client' });
    expect(queries()).toBe(2);
  });

  it('accepts a new key at once after keysChanged', async () => {
    const { h, clock, check, queries } = await open();
    const first = await addKey(h);
    await expect(check.verify(await sign(first, clock), MCP)).resolves.not.toBeNull();

    const later = await addKey(h);
    check.keysChanged();
    await expect(check.verify(await sign(later, clock), MCP)).resolves.not.toBeNull();
    expect(queries()).toBe(2);
    // keysChanged allows one reload only.
    await expect(check.verify(randomKid(await sign(later, clock)), MCP)).resolves.toBeNull();
    expect(queries()).toBe(2);
  });
});
