import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';

import { BLOB_VERSION, LOST, additionalData, decodeBlob, encodeBlob, unlessLost } from '../../src/store/index.js';
import type { OpenSystemStore } from '../../src/store/index.js';
import { newHarness, openMigrated } from './support/harness.js';
import type { Harness } from './support/harness.js';

describe('blob format', () => {
  it('writes the layout of the spec byte by byte', () => {
    const nonce = Buffer.from('000102030405060708090a0b', 'hex');
    const ciphertext = Buffer.from('c0ffee', 'hex');
    const tag = Buffer.from('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff', 'hex');
    const blob = encodeBlob({ keyId: 'dk_A', nonce, ciphertext, tag });

    expect([...blob]).toEqual([
      0x01, // format version
      0x04, // length of the key ID
      0x64, 0x6b, 0x5f, 0x41, // 'dk_A' in ASCII
      0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, // nonce
      0xc0, 0xff, 0xee, // ciphertext
      0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe, 0xff, // tag
    ]);
    expect(decodeBlob(blob)).toEqual({ keyId: 'dk_A', nonce, ciphertext, tag });
  });

  it('refuses bytes without the layout', () => {
    expect(decodeBlob(Buffer.from([0x02, 0x01, 0x41]))).toBeNull();
    expect(decodeBlob(Buffer.from([BLOB_VERSION, 0x04, 0x41]))).toBeNull();
  });

  it('uses table|column|rowId as the additional data', () => {
    expect(additionalData({ table: 'runs', column: 'input_enc', rowId: 'run_1' }).toString('utf8')).toBe('runs|input_enc|run_1');
    expect(() => additionalData({ table: 'a|b', column: 'c', rowId: 'd' })).toThrow(ZelkovaError);
  });
});

describe('Crypto', () => {
  let harness: Harness;
  let store: OpenSystemStore;

  beforeEach(async () => {
    harness = await newHarness();
    store = await openMigrated(harness);
  });

  afterEach(async () => {
    await store.close();
    await harness.pg.close();
  });

  it('encrypts JSON with AES-256-GCM and a new nonce, and decrypts it', async () => {
    const ctx = { table: 'runs', column: 'input_enc', rowId: 'run_A' };
    const value = { marker: 'hello', n: 3, list: [1, 'two'] };
    const first = await store.crypto.encrypt(value, ctx);
    const second = await store.crypto.encrypt(value, ctx);

    expect(first[0]).toBe(BLOB_VERSION);
    expect(decodeBlob(first)?.keyId).toMatch(/^dk_[0-9A-Z]{26}$/);
    expect(first.equals(second)).toBe(false);
    expect(first.includes(Buffer.from('hello'))).toBe(false);
    expect(await store.crypto.decrypt(first, ctx)).toEqual(value);
  });

  it('fails with internal when one byte of the blob changes', async () => {
    const ctx = { table: 'runs', column: 'input_enc', rowId: 'run_A' };
    const blob = await store.crypto.encrypt('value', ctx);
    blob[blob.length - 20] = (blob[blob.length - 20] as number) ^ 0x01;
    await expect(store.crypto.decrypt(blob, ctx)).rejects.toMatchObject({ code: 'internal' });
  });

  it('acceptance 5: a blob copied from row A to row B fails to decrypt with internal', async () => {
    await sql`create table things (id text primary key, data_enc bytea not null)`.execute(store.db);
    const rowA = { table: 'things', column: 'data_enc', rowId: 'row-a' };
    const rowB = { table: 'things', column: 'data_enc', rowId: 'row-b' };
    const blob = await store.crypto.encrypt({ secret: 'organization data' }, rowA);
    await sql`insert into things (id, data_enc) values ('row-a', ${blob}), ('row-b', ${blob})`.execute(store.db);

    const { rows } = await sql<{ id: string; data_enc: Buffer }>`select id, data_enc from things order by id`.execute(store.db);
    expect(await store.crypto.decrypt(rows[0]!.data_enc, rowA)).toEqual({ secret: 'organization data' });

    const failure = await store.crypto.decrypt(rows[1]!.data_enc, rowB).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ZelkovaError);
    expect((failure as ZelkovaError).code).toBe('internal');

    const line = harness.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['level'] === 'error');
    expect(line).toMatchObject({ table: 'things', column: 'data_enc', rowId: 'row-b' });
    expect(harness.lines.join('\n')).not.toContain('organization data');
  });

  it('keeps the data key wrapped in the database', async () => {
    const { rows } = await sql<{ wrapped_key: Buffer; master_key_provider: string }>`select wrapped_key, master_key_provider from data_keys`.execute(store.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.master_key_provider).toBe('env');
    // The wrapped key holds a nonce, 32 bytes of key and a tag.
    expect(rows[0]!.wrapped_key.length).toBe(12 + 32 + 16);
  });

  it('reuses the data key after a restart with the same master key', async () => {
    const ctx = { table: 't', column: 'c', rowId: 'r' };
    const blob = await store.crypto.encrypt('kept', ctx);
    await store.close();
    store = await openMigrated(harness);
    expect(await store.crypto.decrypt(blob, ctx)).toBe('kept');
  });

  it('gives a lost value to unlessLost as LOST, and warns once for each value (#683)', async () => {
    await harness.pg.query(
      `insert into data_keys (id, wrapped_key, master_key_provider, master_key_ref, retired_at, lost_at) values ('dk_lost', '\\x00', 'env', 'lost', now(), now())`,
    );
    const blob = encodeBlob({ keyId: 'dk_lost', nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(1), tag: Buffer.alloc(16) });
    const ctx = { table: 'runs', column: 'result_enc', rowId: 'run_A' };
    expect(await unlessLost(store.crypto.decrypt(blob, ctx))).toBe(LOST);
    await expect(store.crypto.decrypt(blob, ctx)).rejects.toMatchObject({ code: 'non_retryable', details: { reason: 'data_key_lost' } });
    await unlessLost(store.crypto.decrypt(blob, { ...ctx, rowId: 'run_B' }));
    const warnings = harness.lines.filter((line) => line.includes('A value is lost'));
    expect(warnings).toHaveLength(2);
    // Each other error still goes to the caller.
    await expect(unlessLost(store.crypto.decrypt(Buffer.from([0]), ctx))).rejects.toMatchObject({ code: 'internal' });
  });
});
