import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The core exports no rewrap function, and the tests of the system store own the store
// harness. So these tests import both by a relative path, as the tests of the command
// line do.
import { envMasterKeyProvider, openSystemStore, rewrapMasterKey } from '../../core/src/store/index.js';
import type { MasterKeyProvider } from '../../core/src/store/index.js';
import { fakeLogger, fakeLoggerContribution, newHarness, openMigrated } from '../../core/test/store/support/harness.js';
import type { Harness } from '../../core/test/store/support/harness.js';
import { ENCRYPTER_ROLE, KMS_SCOPE, WRAP_AAD, crc32c, createGcpKmsKeyProvider, keyProvider } from '../src/index.js';
import type { GcpKmsOptions } from '../src/index.js';
import { FAKE_TOKEN, startFakeKms } from './support/fake-kms.js';
import type { FakeKms } from './support/fake-kms.js';

const KEY_A = 'projects/p/locations/europe-west3/keyRings/zelkova/cryptoKeys/master-a';
const KEY_B = 'projects/p/locations/europe-west3/keyRings/zelkova/cryptoKeys/master-b';
const tokenAuth = { getAccessToken: async () => FAKE_TOKEN };

let fake: FakeKms;

beforeEach(async () => {
  fake = await startFakeKms();
  fake.addKey(KEY_A);
  fake.addKey(KEY_B);
});

afterEach(async () => {
  await fake.close();
});

const kms = (keyRef: string, extra: Partial<GcpKmsOptions> = {}): MasterKeyProvider =>
  createGcpKmsKeyProvider({ keyRef, endpoint: fake.endpoint, auth: tokenAuth, baseDelayMs: 10, ...extra });

const failureOf = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (e: unknown) => e);

describe('the gcp-kms key provider', () => {
  it('computes CRC32C as KMS does', () => {
    expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283);
  });

  it('shipped test 1: wraps and unwraps a data key, with the additional authenticated data and its CRC32C', async () => {
    const provider = kms(KEY_A);
    expect(provider).toMatchObject({ id: 'gcp-kms', keyRef: KEY_A });
    const dataKey = randomBytes(32);
    const wrapped = await provider.wrap(dataKey);
    expect(wrapped.includes(dataKey)).toBe(false);
    expect(await provider.unwrap(wrapped)).toEqual(dataKey);

    const [encrypt, decrypt] = fake.log;
    expect(encrypt).toMatchObject({ method: 'encrypt', name: KEY_A });
    expect(decrypt).toMatchObject({ method: 'decrypt', name: KEY_A });
    for (const request of [encrypt, decrypt]) {
      expect(request?.body['additionalAuthenticatedData']).toBe(WRAP_AAD.toString('base64'));
      expect(request?.body['additionalAuthenticatedDataCrc32c']).toBe(String(crc32c(WRAP_AAD)));
    }
    expect(encrypt?.body['plaintextCrc32c']).toBe(String(crc32c(dataKey)));
    expect(decrypt?.body['ciphertextCrc32c']).toBe(String(crc32c(wrapped)));
  });

  it('shipped test 2: after a new primary version, an old wrap still unwraps, and keyRef does not change', async () => {
    const provider = kms(KEY_A);
    const dataKey = randomBytes(32);
    const wrapped = await provider.wrap(dataKey);
    fake.rotate(KEY_A);
    expect(await provider.unwrap(wrapped)).toEqual(dataKey);
    expect(provider.keyRef).toBe(KEY_A);
    expect((await provider.wrap(dataKey))[0]).toBe(2);
  });

  it('shipped test 3: two 503 answers, then the third attempt succeeds', async () => {
    fake.faults.push('unavailable', 'unavailable');
    const dataKey = randomBytes(32);
    const wrapped = await kms(KEY_A).wrap(dataKey);
    expect(fake.log).toHaveLength(3);
    expect(await kms(KEY_A).unwrap(wrapped)).toEqual(dataKey);
  });

  it('retries a reset connection and a CRC32C mismatch in the answer', async () => {
    fake.faults.push('reset', 'corrupt');
    const dataKey = randomBytes(32);
    const wrapped = await kms(KEY_A).wrap(dataKey);
    expect(fake.log).toHaveLength(3);
    fake.faults.push('corrupt');
    expect(await kms(KEY_A).unwrap(wrapped)).toEqual(dataKey);
  });

  it('shipped test 4: a KMS that does not answer: each attempt times out, and the call fails within the deadline', async () => {
    const wrapped = await kms(KEY_A).wrap(randomBytes(32));
    fake.faults.push('hang', 'hang', 'hang', 'hang');
    const started = Date.now();
    const error = await failureOf(kms(KEY_A, { timeoutMs: 150, deadlineMs: 400 }).unwrap(wrapped));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(error).toMatchObject({ code: 'source_unavailable', details: { source: 'key-service' } });
    expect((error as Error).message).toContain(`Google Cloud KMS decrypt on ${KEY_A} failed: no answer in`);
  });

  it('a call with no answer stops after the attempts, and a token request with no answer times out', async () => {
    fake.faults.push('hang', 'hang', 'hang');
    const error = await failureOf(kms(KEY_A, { timeoutMs: 100, attempts: 3 }).wrap(randomBytes(32)));
    expect(error).toMatchObject({ code: 'source_unavailable', details: { attempts: 3 } });
    expect(fake.log).toHaveLength(3);

    const stuck = { getAccessToken: () => new Promise<string>(() => {}) };
    const late = await failureOf(kms(KEY_A, { auth: stuck, timeoutMs: 100, attempts: 10, deadlineMs: 300 }).wrap(randomBytes(32)));
    expect(late).toMatchObject({ code: 'source_unavailable' });
    expect((late as Error).message).toContain('Application Default Credentials gave no access token: no token in');
  });

  it('shipped test 5: a key reference with a key version, or of a different form, fails, and no call goes to KMS', () => {
    expect(() => keyProvider.create({ keyRef: `${KEY_A}/cryptoKeyVersions/1`, setting: 'ZELKOVA_MASTER_KEY_REF' })).toThrow(
      expect.objectContaining({ code: 'invalid_input', message: expect.stringContaining('ZELKOVA_MASTER_KEY_REF names a key version.') }),
    );
    expect(() => keyProvider.create({ keyRef: 'arn:aws:kms:eu-central-1:1:key/k', setting: 'ZELKOVA_NEW_MASTER_KEY_REF' })).toThrow(
      'ZELKOVA_NEW_MASTER_KEY_REF is not the resource name of a KMS key.',
    );
    expect(() => keyProvider.create({ keyRef: undefined, setting: 'ZELKOVA_MASTER_KEY_REF' })).toThrow(
      'ZELKOVA_MASTER_KEY_REF is missing. Give the resource name of the KMS key.',
    );
    expect(keyProvider.kind).toBe('gcp-kms');
    expect(keyProvider.create({ keyRef: KEY_A, setting: 'ZELKOVA_MASTER_KEY_REF' }).keyRef).toBe(KEY_A);
    expect(fake.log).toEqual([]);
  });

  it('shipped test 6: a key without the IAM role fails at once, and the message names the role', async () => {
    fake.denied.add(KEY_A);
    const error = await failureOf(kms(KEY_A).wrap(randomBytes(32)));
    expect(fake.log).toHaveLength(1);
    expect(error).toMatchObject({ code: 'permission_denied', details: { source: 'key-service', status: 403, attempts: 1 } });
    expect((error as Error).message).toContain('PERMISSION_DENIED');
    expect((error as Error).message).toContain(ENCRYPTER_ROLE);
  });

  it('fails at once for a disabled key version and for missing credentials', async () => {
    const wrapped = await kms(KEY_A).wrap(randomBytes(32));
    fake.rotate(KEY_A);
    fake.setState(KEY_A, 1, 'DISABLED');
    const disabled = await failureOf(kms(KEY_A).unwrap(wrapped));
    expect(disabled).toMatchObject({ code: 'non_retryable', details: { status: 400, attempts: 1 } });
    expect((disabled as Error).message).toContain('FAILED_PRECONDITION');

    const none = { getAccessToken: () => Promise.reject(new Error('Could not load the default credentials.')) };
    const unauthenticated = await failureOf(kms(KEY_A, { auth: none }).wrap(randomBytes(32)));
    expect(unauthenticated).toMatchObject({ code: 'unauthenticated', details: { attempts: 1 } });
    expect((unauthenticated as Error).message).toContain('Could not load the default credentials.');
  });

  it('the health probe gives ok while KMS answers, and unavailable after one failed attempt', async () => {
    expect(await kms(KEY_A).check?.()).toBe('ok');
    fake.faults.push('unavailable');
    const before = fake.log.length;
    expect(await kms(KEY_A).check?.()).toBe('unavailable');
    expect(fake.log.length - before).toBe(1);
    expect(await kms(KEY_A, { endpoint: 'http://127.0.0.1:1' }).check?.()).toBe('unavailable');
  });

  it('gets a token from the metadata server with ADC, with the scope of Cloud KMS, and keeps it', async () => {
    const saved = { ...process.env };
    const empty = await mkdtemp(join(tmpdir(), 'zelkova-no-gcloud-'));
    // GCE_METADATA_HOST points google-auth-library at the fake. CLOUDSDK_CONFIG hides the gcloud file.
    process.env['GCE_METADATA_HOST'] = fake.host;
    process.env['CLOUDSDK_CONFIG'] = empty;
    delete process.env['GOOGLE_APPLICATION_CREDENTIALS'];
    try {
      const provider = createGcpKmsKeyProvider({ keyRef: KEY_A, endpoint: fake.endpoint });
      const dataKey = randomBytes(32);
      expect(await provider.unwrap(await provider.wrap(dataKey))).toEqual(dataKey);
      expect(fake.tokenRequests).toEqual([KMS_SCOPE]);
    } finally {
      process.env = saved;
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe('zelkova keys rewrap with gcp-kms', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await newHarness();
  });

  afterEach(async () => {
    await harness.pg.close();
  });

  const rewrap = (oldKey: MasterKeyProvider, newKey: MasterKeyProvider): ReturnType<typeof rewrapMasterKey> =>
    rewrapMasterKey({
      connection: harness.options.connection,
      oldMasterKeyProvider: oldKey,
      newMasterKeyProvider: newKey,
      logger: fakeLogger,
      contributions: [fakeLoggerContribution],
      nodeEnv: 'test',
    });

  it('shipped test 7: moves each data key from env to gcp-kms, then to a second KMS key, and a second run changes nothing', async () => {
    const env = envMasterKeyProvider(randomBytes(32));
    harness.options = { ...harness.options, masterKeyProvider: env };
    let store = await openMigrated(harness);
    const ctx = { table: 't', column: 'c_enc', rowId: 'r1' };
    const blob = await store.crypto.encrypt('kept', ctx);
    const { rows } = await harness.pg.query<{ id: string; wrapped_key: Uint8Array }>('select id, wrapped_key from data_keys order by id');
    const dataKeys = await Promise.all(rows.map((row) => env.unwrap(Buffer.from(row.wrapped_key))));
    await store.close();

    const keyA = kms(KEY_A);
    expect(await rewrap(env, keyA)).toEqual({ rewrapped: rows.map((row) => row.id), alreadyRewrapped: [] });
    expect(await rewrap(env, keyA)).toEqual({ rewrapped: [], alreadyRewrapped: rows.map((row) => row.id) });

    const keyB = kms(KEY_B);
    expect(await rewrap(keyA, keyB)).toEqual({ rewrapped: rows.map((row) => row.id), alreadyRewrapped: [] });
    await expect(rewrap(kms(KEY_B), keyB)).rejects.toThrow('The new master key is the same as the old master key');

    store = await openSystemStore({ ...harness.options, masterKeyProvider: keyB });
    expect(await store.crypto.decrypt(blob, ctx)).toBe('kept');
    // A copy of the database holds no data key in plain text.
    const { rows: after } = await harness.pg.query<{ wrapped_key: Uint8Array; master_key_provider: string; master_key_ref: string }>(
      'select wrapped_key, master_key_provider, master_key_ref from data_keys order by id',
    );
    expect(after.map((row) => [row.master_key_provider, row.master_key_ref])).toEqual(rows.map(() => ['gcp-kms', KEY_B]));
    const dump = Buffer.concat(after.map((row) => Buffer.from(row.wrapped_key)));
    for (const dataKey of dataKeys) expect(dump.includes(dataKey)).toBe(false);
    await store.close();

    // The env key no longer opens the store.
    await expect(openSystemStore(harness.options)).rejects.toThrow(/Use the same master key/);
  });

  it('a rewrap to a key without the IAM role fails, and changes no data key', async () => {
    const env = envMasterKeyProvider(randomBytes(32));
    harness.options = { ...harness.options, masterKeyProvider: env };
    const store = await openMigrated(harness);
    const before = await harness.pg.query('select * from data_keys');
    fake.denied.add(KEY_A);
    await expect(rewrap(env, kms(KEY_A))).rejects.toThrow(ENCRYPTER_ROLE);
    expect((await harness.pg.query('select * from data_keys')).rows).toEqual(before.rows);
    await store.close();
  });
});
