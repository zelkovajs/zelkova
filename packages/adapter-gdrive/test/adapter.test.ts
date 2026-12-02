import { inspect } from 'node:util';

import { beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError, defineAdapters, fileContext } from '@zelkovajs/core/contracts';
import type { AdapterCallContext } from '@zelkovajs/core/contracts';
import { storageAdapterConformance } from '@zelkovajs/core/testing/storage';

import { GoogleDriveAdapter } from '../src/index.js';

import { createFakeDrive } from './support/fake-drive.js';
import type { FakeDrive } from './support/fake-drive.js';

const context = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({ signal, idempotencyKey: 'test:call' });
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);
const FOLDER = 'application/vnd.google-apps.folder';
const GOOGLE_DOC = 'application/vnd.google-apps.document';

const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ZelkovaError);
  return error as ZelkovaError;
};

// The adapter passes the storage conformance suite against the in-process fake. The fake
// gives small pages, so the adapter must read each page of a Drive search.
const shared = createFakeDrive();
shared.maxPageSize = 2;
storageAdapterConformance(async () => new GoogleDriveAdapter({ sharedDrive: 'Reports', rootFolder: 'zelkova', credentials: 'gdrive' }, { fetch: shared.fetch }), {
  credential: shared.key,
  rejectedCredential: shared.otherKey,
  slow: (adapter, ctx) => {
    shared.delay(5_000);
    return adapter.get('conformance/slow.txt', ctx).finally(() => shared.delay(0));
  },
  errors: [
    {
      name: 'a throttle',
      call: (adapter, ctx) => {
        shared.failNext({ status: 403, reason: 'userRateLimitExceeded' });
        return adapter.get('a.txt', ctx);
      },
      code: 'rate_limited',
    },
    {
      name: 'a server error',
      call: (adapter, ctx) => {
        shared.failNext({ status: 503, reason: 'backendError' });
        return adapter.list('', { limit: 10 }, ctx);
      },
      code: 'source_unavailable',
    },
    {
      name: 'a put of a Google Doc',
      call: (adapter, ctx) => adapter.put('doc', text('x'), { contentType: GOOGLE_DOC }, ctx),
      code: 'invalid_input',
    },
  ],
});

// #region gdrive-adapter
// The finished reports go to the shared drive "Reports", below the folder "zelkova".
// The secret `connection.gdrive` holds the JSON key of the service account.
const adapters = {
  drive: GoogleDriveAdapter.configure({ sharedDrive: 'Reports', rootFolder: 'zelkova', credentials: 'gdrive' }),
};
// #endregion gdrive-adapter

describe('GoogleDriveAdapter', () => {
  let drive: FakeDrive;
  let adapter: GoogleDriveAdapter;

  beforeEach(async () => {
    drive = createFakeDrive();
    adapter = new GoogleDriveAdapter({ sharedDrive: 'Reports', rootFolder: 'zelkova/out', credentials: 'gdrive' }, { fetch: drive.fetch });
    await adapter.open(drive.key);
  });

  it('is a storage adapter that the application module accepts', () => {
    const registry = defineAdapters(adapters);
    expect(registry.get('drive')).toMatchObject({ kind: 'storage', system: 'gdrive', secret: 'connection.gdrive' });
    expect(() =>
      fileContext('reports', {
        routes: { 'shared/': 'drive' },
        writeTo: 'drive',
        permissions: { read: 'reports:read', write: 'reports:write' },
      }),
    ).not.toThrow();
  });

  it('refuses a config that is not valid', () => {
    const bad = [
      {},
      { sharedDrive: '', credentials: 'gdrive' },
      { sharedDrive: 'Reports' },
      { sharedDrive: 'Reports', credentials: 'gdrive', rootFolder: '/abs' },
      { sharedDrive: 'Reports', credentials: 'gdrive', rootFolder: 'a/../b' },
      { sharedDrive: 'Reports', credentials: 'gdrive', folder: 'x' },
    ];
    for (const config of bad) {
      expect(() => new GoogleDriveAdapter(config as never), JSON.stringify(config)).toThrow(ZelkovaError);
    }
  });

  it('creates each folder of the path, and finds the shared drive by its ID too', async () => {
    await adapter.put('2026/12/report.md', text('# Report'), { contentType: 'text/markdown' }, context());
    const folder = drive.folderAt('zelkova/out/2026/12');
    expect(folder).not.toBeNull();
    const file = [...drive.items.values()].find((item) => item.parent === folder);
    expect(file).toMatchObject({ name: 'report.md', mimeType: 'text/markdown' });

    const byId = new GoogleDriveAdapter({ sharedDrive: drive.driveId, rootFolder: 'zelkova/out', credentials: 'gdrive' }, { fetch: drive.fetch });
    await byId.open(drive.key);
    expect(decode((await byId.get('2026/12/report.md', context()))!.body)).toBe('# Report');
  });

  it('fails with conflict on a read of two files with one name, and does not choose one', async () => {
    await adapter.put('report.md', text('first'), {}, context());
    const parent = drive.folderAt('zelkova/out')!;
    drive.add({ name: 'report.md', mimeType: 'text/markdown', parent, body: text('second') });

    expect((await failure(adapter.get('report.md', context()))).code).toBe('conflict');
    expect((await failure(adapter.put('report.md', text('third'), {}, context()))).code).toBe('conflict');
    expect((await failure(adapter.delete('report.md', context()))).code).toBe('conflict');
    // The list shows the path once.
    const page = await adapter.list('', { limit: 10 }, context());
    expect(page.items.map((item) => item.path)).toEqual(['report.md']);
    // No call changed or trashed either file.
    const files = [...drive.items.values()].filter((item) => item.name === 'report.md');
    expect(files.map((item) => [decode(item.body), item.trashed]).sort()).toEqual([
      ['first', false],
      ['second', false],
    ]);
  });

  it('replaces the content of the file that exists, and makes no second file', async () => {
    const first = await adapter.put('notes.txt', text('one'), { contentType: 'text/plain' }, context());
    const second = await adapter.put('notes.txt', text('two two'), { contentType: 'text/plain' }, context());
    const files = [...drive.items.values()].filter((item) => item.name === 'notes.txt');
    expect(files).toHaveLength(1);
    expect(decode(files[0]!.body)).toBe('two two');
    expect(second.size).toBe(7);
    expect(second.etag).not.toBe(first.etag);
  });

  it('makes one file when two puts of a new path run at the same time', async () => {
    await Promise.all([adapter.put('a/same.txt', text('1'), {}, context()), adapter.put('a/same.txt', text('2'), {}, context())]);
    expect([...drive.items.values()].filter((item) => item.name === 'same.txt')).toHaveLength(1);
    expect([...drive.items.values()].filter((item) => item.name === 'a' && item.mimeType === FOLDER)).toHaveLength(1);
  });

  it('exports a Google Doc as PDF, and reports that content type', async () => {
    await adapter.put('x.txt', text('x'), {}, context());
    const parent = drive.folderAt('zelkova/out')!;
    const pdf = text('%PDF-1.7 fake');
    drive.add({ name: 'Plan', mimeType: GOOGLE_DOC, parent, pdf });

    const file = await adapter.get('Plan', context());
    expect(file).toMatchObject({ path: 'Plan', contentType: 'application/pdf', size: pdf.byteLength });
    expect(decode(file!.body)).toBe('%PDF-1.7 fake');
    expect(drive.requests.some((request) => request.url.includes('/export?') && request.url.includes('mimeType=application%2Fpdf'))).toBe(true);

    const listed = await adapter.list('', { limit: 10 }, context());
    expect(listed.items.find((item) => item.path === 'Plan')).toMatchObject({ contentType: 'application/pdf', size: 0 });

    const error = await failure(adapter.put('Plan', text('new'), {}, context()));
    expect(error.code).toBe('invalid_input');
    expect(error.details?.reason).toBe('google_type');
  });

  it('does not read a Google file that has no PDF export, such as a form', async () => {
    await adapter.put('x.txt', text('x'), {}, context());
    drive.add({ name: 'Survey', mimeType: 'application/vnd.google-apps.form', parent: drive.folderAt('zelkova/out')! });
    expect((await failure(adapter.get('Survey', context()))).code).toBe('invalid_input');
    const listed = await adapter.list('', { limit: 10 }, context());
    expect(listed.items.map((item) => item.path)).toEqual(['x.txt']);
  });

  it('moves a deleted file to the trash', async () => {
    await adapter.put('old.txt', text('old'), {}, context());
    await adapter.delete('old.txt', context());
    expect([...drive.items.values()].find((item) => item.name === 'old.txt')?.trashed).toBe(true);
    expect(await adapter.get('old.txt', context())).toBeNull();
  });

  it('keeps a file and a folder with one name apart', async () => {
    await adapter.put('a', text('file'), {}, context());
    await adapter.put('a/b.txt', text('inside'), {}, context());
    expect(decode((await adapter.get('a', context()))!.body)).toBe('file');
    expect(decode((await adapter.get('a/b.txt', context()))!.body)).toBe('inside');
  });

  it('maps the errors of Drive to contract errors', async () => {
    drive.failNext({ status: 429, reason: 'rateLimitExceeded', retryAfter: '7' });
    const throttle = await failure(adapter.get('a.txt', context()));
    expect(throttle.code).toBe('rate_limited');
    expect(throttle.details?.retryAfter).toBe('7s');

    drive.failNext({ status: 401, reason: 'authError' });
    const rejected = await failure(adapter.get('a.txt', context()));
    expect(rejected.code).toBe('source_unavailable');
    expect(rejected.details?.reason).toBe('credential_rejected');

    drive.failNext({ status: 403, reason: 'insufficientFilePermissions' });
    expect((await failure(adapter.get('a.txt', context()))).details?.reason).toBe('access_refused');
  });

  it('fails to open for a shared drive that the service account does not see', async () => {
    const other = new GoogleDriveAdapter({ sharedDrive: 'Finance', credentials: 'gdrive' }, { fetch: drive.fetch });
    const error = await failure(other.open(drive.key));
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.reason).toBe('shared_drive_not_found');
  });

  it('opens when Drive is down, and finds the shared drive at the first call', async () => {
    const later = new GoogleDriveAdapter({ sharedDrive: 'Reports', credentials: 'gdrive' }, { fetch: drive.fetch });
    drive.failNext({ status: 503, reason: 'backendError' });
    await later.open(drive.key);
    await expect(later.get('missing.txt', context())).resolves.toBeNull();
  });

  describe('the service account key', () => {
    const privateKeyOf = (json: string): string => (JSON.parse(json) as { private_key: string }).private_key;
    /** The base64 lines of the private key, without the PEM frame. */
    const keyLines = (json: string): string[] =>
      privateKeyOf(json)
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('-----'));

    const expectNoKey = (error: ZelkovaError, json: string): void => {
      const dump = `${error.message}\n${JSON.stringify(error.details ?? {})}\n${inspect(error, { depth: 20 })}`;
      for (const line of keyLines(json)) expect(dump).not.toContain(line);
    };

    it('rejects a credential that is not a service account key, and quotes no part of it', async () => {
      const key = JSON.parse(drive.key) as Record<string, string>;
      const broken = [
        drive.key.slice(0, -10),
        JSON.stringify({ ...key, type: 'authorized_user' }),
        JSON.stringify({ ...key, client_email: '' }),
        JSON.stringify({ ...key, private_key: `${key['private_key']!.slice(0, 200)}broken` }),
        '',
      ];
      for (const credential of broken) {
        const fresh = new GoogleDriveAdapter({ sharedDrive: 'Reports', credentials: 'gdrive' }, { fetch: drive.fetch });
        const error = await failure(fresh.open(credential));
        expect(error.code).toBe('source_unavailable');
        expect(error.details?.reason).toBe('credential_rejected');
        expectNoKey(error, drive.key);
      }
      const fresh = new GoogleDriveAdapter({ sharedDrive: 'Reports', credentials: 'gdrive' }, { fetch: drive.fetch });
      expect((await failure(fresh.open(null))).details?.reason).toBe('credential_rejected');
    });

    it('maps a key that Google rejects to credential_rejected, and the error holds no part of it', async () => {
      const fresh = new GoogleDriveAdapter({ sharedDrive: 'Reports', credentials: 'gdrive' }, { fetch: drive.fetch });
      const error = await failure(fresh.open(drive.otherKey));
      expect(error.code).toBe('source_unavailable');
      expect(error.details?.reason).toBe('credential_rejected');
      expectNoKey(error, drive.otherKey);
    });

    it('sends no part of the key to Drive', () => {
      for (const request of drive.requests) {
        for (const line of keyLines(drive.key)) expect(request.url).not.toContain(line);
      }
    });
  });
});
