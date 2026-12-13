import { describe, expect, it } from 'vitest';

import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';

describe('fakeSecretStore', () => {
  it('acceptance 9: reads each reference, changes the revision at set, and fails each call while it is not reachable', async () => {
    const store = fakeSecretStore({ a: '1' });
    expect(store.status().state).toBe('unknown');
    const first = await store.revision();

    const read = await store.read(['a', 'b']);
    expect(read.get('a')).toEqual({ value: '1' });
    expect(read.get('b')).toMatchObject({ error: { code: 'not_found' } });
    expect(store.status()).toMatchObject({ state: 'ok', code: null });

    store.set('a', '2');
    expect(await store.revision()).not.toBe(first);
    expect((await store.read(['a'])).get('a')).toEqual({ value: '2' });

    store.reachable = false;
    await expect(store.read(['a'])).rejects.toMatchObject({ code: 'source_unavailable' });
    await expect(store.revision()).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(store.status()).toMatchObject({ state: 'unavailable', code: 'source_unavailable' });
    expect(store.calls()).toEqual(['revision', 'read', 'revision', 'read', 'read', 'revision']);
  });

  it('refuses an empty reference in validate', () => {
    expect(() => fakeSecretStore().validate('')).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  });
});
