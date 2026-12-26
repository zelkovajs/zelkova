import { inspect } from 'node:util';

import { beforeEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext } from '@zelkovajs/adapter-kit/contracts';
import { defineAdapters, fileContext } from '@zelkovajs/core/contracts';
import { storageAdapterConformance } from '@zelkovajs/core/testing/storage';

import { GoogleDriveAdapter } from '../src/index.js';

import { FOLDER, createFakeDrive } from './support/fake-drive.js';
import type { FakeDrive } from './support/fake-drive.js';

const context = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({ signal, idempotencyKey: 'test:call' });
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);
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

// The adapter passes the suite with the `authorized_user` JSON of a person too: in My
// Drive, and in a shared drive.
const mine = createFakeDrive();
mine.maxPageSize = 2;
storageAdapterConformance(async () => new GoogleDriveAdapter({ myDrive: true, rootFolder: 'zelkova', credentials: 'gdrive' }, { fetch: mine.fetch }), {
  credential: mine.userCredential,
  rejectedCredential: mine.otherUserCredential,
  errors: [
    {
      name: 'a full storage quota',
      call: (adapter, ctx) => {
        mine.failNext({ status: 403, reason: 'storageQuotaExceeded' });
        return adapter.get('a.txt', ctx);
      },
      code: 'source_unavailable',
    },
  ],
});
const sharedByPerson = createFakeDrive();
storageAdapterConformance(
  async () => new GoogleDriveAdapter({ sharedDrive: 'Reports', rootFolder: 'zelkova', credentials: 'gdrive' }, { fetch: sharedByPerson.fetch }),
  { credential: sharedByPerson.userCredential, rejectedCredential: sharedByPerson.otherUserCredential },
);

// #region gdrive-adapter
// The finished reports go to the shared drive "Reports", below the folder "zelkova".
// The secret `connection.gdrive` holds the JSON key of the service account.
const adapters = {
  drive: GoogleDriveAdapter.configure({ sharedDrive: 'Reports', rootFolder: 'zelkova', credentials: 'gdrive' }),
};
// #endregion gdrive-adapter

// #region gdrive-my-drive
// The finished reports go to the My Drive of a person, below the folder "zelkova/reports".
// The secret `connection.gdrive` holds the `authorized_user` JSON from the login command.
const personal = {
  drive: GoogleDriveAdapter.configure({ myDrive: true, rootFolder: 'zelkova/reports', credentials: 'gdrive' }),
};
// #endregion gdrive-my-drive

describe('GoogleDriveAdapter', () => {
  let drive: FakeDrive;
  let adapter: GoogleDriveAdapter;

  beforeEach(async () => {
    drive = createFakeDrive();
    adapter = new GoogleDriveAdapter({ sharedDrive: 'Reports', rootFolder: 'zelkova/out', credentials: 'gdrive' }, { fetch: drive.fetch });
    await adapter.open(drive.key);
  });

  it('describes the drive and the root folder', () => {
    expect(adapter.describe()).toEqual({
      source: [
        { name: 'Shared drive', value: 'Reports' },
        { name: 'Root folder', value: '/zelkova/out' },
      ],
    });
    expect(new GoogleDriveAdapter({ myDrive: true, credentials: 'gdrive' }).describe()).toEqual({
      source: [
        { name: 'Drive', value: 'My Drive' },
        { name: 'Root folder', value: '/' },
      ],
    });
  });

  it('is a storage adapter that the application module accepts', () => {
    const registry = defineAdapters(adapters);
    expect(registry.get('drive')).toMatchObject({ kind: 'storage', system: 'gdrive', secret: 'connection.gdrive' });
    expect(defineAdapters(personal).get('drive')).toMatchObject({ kind: 'storage', system: 'gdrive', secret: 'connection.gdrive' });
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
      { myDrive: true, sharedDrive: 'Reports', credentials: 'gdrive' },
      { myDrive: false, credentials: 'gdrive' },
      { myDrive: 'yes', credentials: 'gdrive' },
      { myDrive: true },
      { myDrive: true, credentials: 'gdrive', rootFolder: '../x' },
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

    drive.failNext({ status: 408, reason: 'requestTimeout' });
    const late = await failure(adapter.get('a.txt', context()));
    expect(late.code).toBe('source_unavailable');
    expect(late.details?.reason).toBe('request_timeout');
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

  it('opens after a 408 of Drive, and finds the shared drive at the first call', async () => {
    const later = new GoogleDriveAdapter({ sharedDrive: 'Reports', credentials: 'gdrive' }, { fetch: drive.fetch });
    drive.failNext({ status: 408, reason: 'requestTimeout' });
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

describe('GoogleDriveAdapter in My Drive', () => {
  let drive: FakeDrive;
  let adapter: GoogleDriveAdapter;
  const make = (): GoogleDriveAdapter => new GoogleDriveAdapter({ myDrive: true, rootFolder: 'zelkova/out', credentials: 'gdrive' }, { fetch: drive.fetch });

  beforeEach(async () => {
    drive = createFakeDrive();
    adapter = make();
    await adapter.open(drive.userCredential);
  });

  it('creates each folder of the root folder and of the path below the root of My Drive', async () => {
    await adapter.put('2026/report.md', text('# Report'), { contentType: 'text/markdown' }, context());
    const folder = drive.folderAt('zelkova/out/2026', 'my');
    expect(folder).not.toBeNull();
    expect([...drive.items.values()].find((item) => item.parent === folder)).toMatchObject({ name: 'report.md', mimeType: 'text/markdown' });
    expect(drive.folderAt('zelkova', 'shared')).toBeNull();
    expect(decode((await adapter.get('2026/report.md', context()))!.body)).toBe('# Report');
  });

  it('fails with conflict on two files with one name, and does not choose one', async () => {
    await adapter.put('report.md', text('first'), {}, context());
    drive.add({ name: 'report.md', mimeType: 'text/markdown', parent: drive.folderAt('zelkova/out', 'my')!, body: text('second') });
    expect((await failure(adapter.get('report.md', context()))).code).toBe('conflict');
    expect((await failure(adapter.put('report.md', text('third'), {}, context()))).code).toBe('conflict');
    expect((await failure(adapter.delete('report.md', context()))).code).toBe('conflict');
  });

  it('exports a Google Doc as PDF', async () => {
    await adapter.put('x.txt', text('x'), {}, context());
    drive.add({ name: 'Plan', mimeType: GOOGLE_DOC, parent: drive.folderAt('zelkova/out', 'my')!, pdf: text('%PDF-1.7 fake') });
    const file = await adapter.get('Plan', context());
    expect(file).toMatchObject({ path: 'Plan', contentType: 'application/pdf' });
    expect(decode(file!.body)).toBe('%PDF-1.7 fake');
  });

  it('does not see a file that a person made in the Drive UI, because of the drive.file scope', async () => {
    await adapter.put('x.txt', text('x'), {}, context());
    drive.add({ name: 'Notes', mimeType: GOOGLE_DOC, parent: drive.folderAt('zelkova/out', 'my')!, pdf: text('%PDF'), byPerson: true });
    expect(await adapter.get('Notes', context())).toBeNull();
    expect((await adapter.list('', { limit: 10 }, context())).items.map((item) => item.path)).toEqual(['x.txt']);
  });

  it('moves a deleted file to the trash', async () => {
    await adapter.put('old.txt', text('old'), {}, context());
    await adapter.delete('old.txt', context());
    expect([...drive.items.values()].find((item) => item.name === 'old.txt')?.trashed).toBe(true);
    expect(await adapter.get('old.txt', context())).toBeNull();
  });

  it('maps a revoked refresh token to credential_rejected', async () => {
    drive.revoke();
    const fresh = make();
    const error = await failure(fresh.open(drive.userCredential));
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.reason).toBe('credential_rejected');
    expect(error.details?.driveReason).toBe('invalid_grant');
  });

  it('maps a full storage quota to source_unavailable with storage_quota_exceeded', async () => {
    drive.failNext({ status: 403, reason: 'storageQuotaExceeded' });
    const error = await failure(adapter.put('big.bin', text('x'), {}, context()));
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.reason).toBe('storage_quota_exceeded');
  });

  it('refuses a service account key, because a service account has no storage in My Drive', async () => {
    const error = await failure(make().open(drive.key));
    expect(error.code).toBe('source_unavailable');
    expect(error.details?.reason).toBe('credential_rejected');
  });

  it('rejects an authorized_user JSON that lacks a field', async () => {
    const value = JSON.parse(drive.userCredential) as Record<string, string>;
    for (const field of ['client_id', 'client_secret', 'refresh_token']) {
      const error = await failure(make().open(JSON.stringify({ ...value, [field]: '' })));
      expect(error.details?.reason).toBe('credential_rejected');
    }
  });

  it('opens when the token endpoint is down, and gets the token at the first call', async () => {
    let failed = false;
    const failing: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('https://oauth2.googleapis.com/') && !failed) {
        failed = true;
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      }
      return drive.fetch(input, init);
    };
    const offline = new GoogleDriveAdapter({ myDrive: true, credentials: 'gdrive' }, { fetch: failing });
    await offline.open(drive.userCredential);
    await expect(offline.get('missing.txt', context())).resolves.toBeNull();
    expect(failed).toBe(true);
  });

  describe('the secrets of the authorized_user JSON', () => {
    /** The client secret, the refresh token and each access token of the fake. */
    const secrets = (): string[] => {
      const value = JSON.parse(drive.userCredential) as Record<string, string>;
      const other = JSON.parse(drive.otherUserCredential) as Record<string, string>;
      return [value['client_secret']!, value['refresh_token']!, other['refresh_token']!, ...drive.accessTokens];
    };
    const expectNoSecret = (error: ZelkovaError): void => {
      const dump = `${error.message}\n${JSON.stringify(error.details ?? {})}\n${inspect(error, { depth: 30, showHidden: true })}`;
      for (const value of secrets()) expect(dump).not.toContain(value);
    };

    it('keeps each secret out of each error', async () => {
      const errors: ZelkovaError[] = [];
      errors.push(await failure(make().open(drive.otherUserCredential)));
      drive.failNext({ status: 403, reason: 'storageQuotaExceeded' });
      errors.push(await failure(adapter.put('a.txt', text('x'), {}, context())));
      drive.failNext({ status: 401, reason: 'authError' });
      errors.push(await failure(adapter.get('a.txt', context())));
      drive.failNext({ status: 503, reason: 'backendError' });
      errors.push(await failure(adapter.list('', { limit: 10 }, context())));
      drive.revoke();
      errors.push(await failure(make().open(drive.userCredential)));
      const value = JSON.parse(drive.userCredential) as Record<string, string>;
      errors.push(await failure(make().open(JSON.stringify({ ...value, client_id: '' }))));
      errors.push(await failure(make().open(drive.userCredential.slice(0, -5))));
      expect(drive.accessTokens.length).toBeGreaterThan(0);
      for (const error of errors) expectNoSecret(error);
    });

    it('sends no secret in a URL', async () => {
      await adapter.put('a.txt', text('x'), {}, context());
      for (const request of drive.requests) for (const value of secrets()) expect(request.url).not.toContain(value);
    });
  });
});
