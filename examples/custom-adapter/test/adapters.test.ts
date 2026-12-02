import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkApplication, moduleOptionsOf } from '@zelkovajs/core';
import { defineAdapters } from '@zelkovajs/core/contracts';
import { databaseAdapterConformance } from '@zelkovajs/core/testing/database';
import { modelAdapterConformance } from '@zelkovajs/core/testing/model';
import { storageAdapterConformance } from '@zelkovajs/core/testing/storage';

import { AppModule } from '../app/app.module.js';
import { ExampleModel, FileStoreAdapter, KeyValueAdapter } from '../src/index.js';
import { FAKE_API_KEY, FakeService } from './support/fake-service.js';

// #region fake
// Each suite runs against an in-process fake of the service, never the real service.
const service = new FakeService();
beforeAll(() => service.listen());
afterAll(() => service.close());
// #endregion fake

// #region database
describe('KeyValueAdapter', () => {
  databaseAdapterConformance(async () => new KeyValueAdapter({ baseUrl: service.baseUrl }), {
    credential: FAKE_API_KEY,
    rejectedCredential: 'wrong-key',
    read: ['getValue', { key: 'greeting' }],
    missing: ['dropTable', {}],
    slow: ['getValue', { key: 'slow' }],
    errors: [{ call: ['getValue', { key: 'no-such-key' }], code: 'not_found' }],
  });
});
// #endregion database

// #region storage
describe('FileStoreAdapter', () => {
  storageAdapterConformance(async () => new FileStoreAdapter({ baseUrl: service.baseUrl }), {
    credential: FAKE_API_KEY,
    rejectedCredential: 'wrong-key',
    slow: (adapter, ctx) => adapter.get('slow/report.md', ctx),
  });
});
// #endregion storage

// #region model
describe('ExampleModel', () => {
  modelAdapterConformance(async () => new ExampleModel({ baseUrl: service.baseUrl, model: 'example-large' }), service.model);
});
// #endregion model

describe('the adapters of the example', () => {
  it('sends the idempotency key with a write', async () => {
    const adapter = new KeyValueAdapter({ baseUrl: service.baseUrl });
    await adapter.open(FAKE_API_KEY);
    await adapter.execute('setValue', { key: 'colour', value: 'green' }, { signal: new AbortController().signal, idempotencyKey: 'run_1:save' });
    expect(service.idempotencyKeys.at(-1)).toBe('run_1:save');
    expect(service.values.get('colour')).toBe('green');
    await adapter.close();
  });

  it('passes the startup checks of the adapters and the models', async () => {
    const options = moduleOptionsOf(AppModule)!;
    const registry = defineAdapters(options.adapters ?? {});
    expect(registry.get('kv')).toEqual({ name: 'kv', kind: 'database', system: 'example-kv', secret: 'connection.example' });
    expect(registry.get('files')).toEqual({ name: 'files', kind: 'storage', system: 'example-files', secret: 'connection.example' });

    const root = fileURLToPath(new URL('..', import.meta.url));
    const result = await checkApplication(options, { cwd: root, env: {}, config: { server: { publicUrl: 'http://localhost:8080' } }, out: () => {} });
    expect(result.counts.models).toBe(1);
  });
});
