import { DataContext, DataSource, Operation, ZelkovaModule, defineRoles, fileContext } from '@zelkovajs/core';
import type { DataAdapterClient } from '@zelkovajs/core';
import { z } from 'zod';

// This directory stands for an application that uses the package. An application
// imports the adapters from the name of the package. The example is a part of the
// package, so it imports them from `src`.
import { ExampleModel, FileStoreAdapter, KeyValueAdapter } from '../src/index.js';

// #region context
/** A data context that reads the key-value store through the adapter `kv`. */
@DataContext('preferences')
export class PreferencesContext {
  constructor(@DataSource('kv') private readonly kv: DataAdapterClient) {}

  @Operation({ input: z.object({ key: z.string() }), permissions: ['preferences:read'] })
  get(input: { key: string }): Promise<{ key: string; value: string }> {
    return this.kv.execute('getValue', input);
  }
}

/** A file context that keeps each file in the file store through the adapter `files`. */
const Reports = fileContext('reports', {
  routes: { '': 'files' },
  writeTo: 'files',
  permissions: { read: 'reports:read', write: 'reports:write' },
});
// #endregion context

const roles = defineRoles({
  reader: ['preferences:read', 'reports:read', 'model:default'],
  writer: ['preferences:read', 'reports:read', 'reports:write', 'model:default'],
});

// #region module
@ZelkovaModule({
  roles,
  contexts: [PreferencesContext, Reports],
  adapters: {
    // The stored secret `connection.example` holds the API key.
    kv: KeyValueAdapter.configure({ baseUrl: 'https://api.example.com', credentials: 'example' }),
    files: FileStoreAdapter.configure({ baseUrl: 'https://api.example.com', credentials: 'example' }),
  },
  models: {
    // The stored secret `model.example` holds the API key.
    default: ExampleModel.configure({
      baseUrl: 'https://api.example.com',
      model: 'example-large',
      credentials: 'example',
      price: { inputPerMTok: 1, outputPerMTok: 5 },
    }),
  },
})
export class AppModule {}
// #endregion module
