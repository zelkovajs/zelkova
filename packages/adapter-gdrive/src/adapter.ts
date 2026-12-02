import { createPrivateKey } from 'node:crypto';
import { Readable } from 'node:stream';

import { drive as driveClient } from '@googleapis/drive';
import type { drive_v3 } from '@googleapis/drive';
import { JWT } from 'google-auth-library';

import { StorageAdapter, ZelkovaError, pathProblem } from '@zelkovajs/core/contracts';
import type { AdapterCallContext, ConfiguredAdapter, FileAdapter, FileInfo, FileObject } from '@zelkovajs/core/contracts';

import { toDriveError } from './errors.js';

/** The configuration of SPECS.md, section "Shipped adapters", part "Google Drive". */
export interface GoogleDriveConfig {
  /** The name or the ID of the shared drive. The service account must be a member of it. */
  sharedDrive: string;
  /** The folder in the shared drive that holds the files, for example `zelkova/reports`. Default: the top of the shared drive. */
  rootFolder?: string;
  /** The name of the stored secret `connection.<credentials>`. The secret holds the JSON key of the service account. */
  credentials: string;
}

/** Options for tests. An application does not set them. */
export interface GoogleDriveAdapterOptions {
  /** The fetch function of each HTTP request, the token request too. Default: the fetch function of the Google client. */
  fetch?: typeof fetch;
}

/** The scope of the token. The adapter reads and writes files in a shared drive. */
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const GOOGLE_TYPE_PREFIX = 'application/vnd.google-apps.';
const PDF = 'application/pdf';

/** The Google types that have no bytes of their own. `get` exports each one as PDF. */
const PDF_EXPORT_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.spreadsheet',
  'application/vnd.google-apps.presentation',
]);

/** The fields of each file that the adapter reads. */
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,version';

/** The parts of the service account key that the adapter uses. */
interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

type DriveFile = drive_v3.Schema$File;

const configKeys = new Set(['sharedDrive', 'rootFolder', 'credentials']);

/**
 * A storage adapter that keeps its files in a Google shared drive. It signs in as a
 * service account, with the JSON key of that account as the credential.
 *
 * A path names folders and a file below `rootFolder`. `put` creates each folder that
 * does not exist. Drive allows two files with one name in a folder. The adapter does
 * not choose one of them: `get`, `put` and `delete` then fail with `conflict`. A `put`
 * on a path that has one file replaces the content of that file, and makes no second file.
 *
 * Google Docs, Sheets and Slides have no bytes of their own. `get` exports each one as
 * PDF and reports `application/pdf`. `put` cannot write one.
 */
@StorageAdapter({ kind: 'gdrive' })
export class GoogleDriveAdapter implements FileAdapter {
  /** Added by `@StorageAdapter`. Returns the adapter for the `adapters` of the application module. */
  declare static configure: (config: GoogleDriveConfig) => ConfiguredAdapter;

  readonly #sharedDrive: string;
  readonly #root: readonly string[];
  readonly #fetch: typeof fetch | undefined;
  #api: drive_v3.Drive | null = null;
  #driveId: string | null = null;
  /** The calls that wait for one key, by key. The adapter runs the calls for one key one after the other. */
  readonly #queues = new Map<string, Promise<void>>();

  /** @throws {ZelkovaError} `invalid_input` if a setting is not valid. */
  constructor(config: GoogleDriveConfig, options: GoogleDriveAdapterOptions = {}) {
    const problems: string[] = [];
    if (typeof config?.sharedDrive !== 'string' || config.sharedDrive.trim() === '') {
      problems.push('The setting "sharedDrive" must be the name or the ID of a shared drive.');
    }
    if (config?.rootFolder !== undefined && config.rootFolder !== '') {
      const problem = typeof config.rootFolder === 'string' ? pathProblem(config.rootFolder) : 'The setting must be a string.';
      if (problem !== null) problems.push(`The setting "rootFolder" is not valid: ${problem}`);
    }
    if (typeof config?.credentials !== 'string' || config.credentials === '') {
      problems.push('The setting "credentials" must name the stored secret that holds the service account key.');
    }
    for (const key of Object.keys(config ?? {})) {
      if (!configKeys.has(key)) problems.push(`The setting "${key}" is not a setting of the Google Drive adapter.`);
    }
    if (problems.length > 0) {
      throw new ZelkovaError('invalid_input', `The Google Drive adapter has problems:\n- ${problems.join('\n- ')}`, { problems });
    }
    this.#sharedDrive = config.sharedDrive.trim();
    this.#root = config.rootFolder === undefined || config.rootFolder === '' ? [] : config.rootFolder.split('/');
    this.#fetch = options.fetch;
  }

  /**
   * Reads the service account key, and finds the shared drive.
   * @throws {ZelkovaError} `source_unavailable` with `details.reason = 'credential_rejected'`
   *   if the key is not a service account key or Google rejects it. `source_unavailable`
   *   with the reason `shared_drive_not_found` if the service account sees no such shared
   *   drive. If Drive is not reachable or limits the rate, `open` does not throw. The
   *   adapter then finds the shared drive at the first call.
   */
  async open(credential: string | null): Promise<void> {
    await this.close();
    const key = readKey(credential);
    const auth = new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: [DRIVE_SCOPE],
      ...(this.#fetch !== undefined ? { transporterOptions: { fetchImplementation: this.#fetch } } : {}),
    });
    const api = driveClient({ version: 'v3', auth });
    try {
      this.#driveId = await this.#findDrive(api, undefined);
    } catch (error) {
      const failure = toDriveError(error);
      const later = failure.code === 'rate_limited' || failure.code === 'timeout' || ['unreachable', 'server_error'].includes(String(failure.details?.reason));
      if (!later) throw failure;
    }
    this.#api = api;
  }

  async close(): Promise<void> {
    this.#api = null;
    this.#driveId = null;
  }

  async get(path: string, ctx: AdapterCallContext): Promise<FileObject | null> {
    stopIfAborted(ctx);
    const { folders, name } = this.#split(path);
    const parent = await this.#folder(folders, false, ctx);
    if (parent === null) return null;
    const file = await this.#onlyFile(parent, name, path, ctx);
    if (file === null) return null;
    const type = file.mimeType ?? '';
    if (type.startsWith(GOOGLE_TYPE_PREFIX) && !PDF_EXPORT_TYPES.has(type)) {
      throw new ZelkovaError('invalid_input', `The path "${path}" names a Google file of the type "${type}". The adapter cannot read this type.`, {
        reason: 'unsupported_google_type',
      });
    }
    const options = { responseType: 'arraybuffer' as const, signal: ctx.signal, retry: false };
    let data: unknown;
    try {
      data = PDF_EXPORT_TYPES.has(type)
        ? (await this.#client().files.export({ fileId: file.id!, mimeType: PDF }, options)).data
        : (await this.#client().files.get({ fileId: file.id!, alt: 'media', supportsAllDrives: true }, options)).data;
    } catch (error) {
      const failure = toDriveError(error, ctx.signal);
      // A delete removed the file after the search.
      if (failure.code === 'not_found') return null;
      throw failure;
    }
    const body = toBytes(data);
    return { ...infoOf(path, file), size: body.byteLength, body };
  }

  async put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext): Promise<FileInfo> {
    stopIfAborted(ctx);
    if (options.contentType?.startsWith(GOOGLE_TYPE_PREFIX) === true) {
      throw new ZelkovaError('invalid_input', `The Google Drive adapter cannot write a Google file, such as a Doc, a Sheet or a Slide.`, {
        reason: 'google_type',
      });
    }
    const { folders, name } = this.#split(path);
    return this.#serial(`file:${path}`, async () => {
      const parent = (await this.#folder(folders, true, ctx))!;
      const found = await this.#children(parent, { name, kind: 'file' }, ctx);
      if (found.length > 1) throw duplicate(path, 'files');
      const existing = found[0];
      if (existing?.mimeType?.startsWith(GOOGLE_TYPE_PREFIX) === true) {
        throw new ZelkovaError('invalid_input', `The path "${path}" names a Google file. The Google Drive adapter cannot write a Google file.`, {
          reason: 'google_type',
        });
      }
      const media = { mimeType: options.contentType ?? 'application/octet-stream', body: Readable.from([Buffer.from(body)]) };
      const call = { signal: ctx.signal, retry: false };
      const response = await this.#request(ctx, () =>
        existing === undefined
          ? this.#client().files.create(
              {
                supportsAllDrives: true,
                fields: FILE_FIELDS,
                requestBody: { name, parents: [parent], ...(options.contentType !== undefined ? { mimeType: options.contentType } : {}) },
                media,
              },
              call,
            )
          : this.#client().files.update(
              {
                fileId: existing.id!,
                supportsAllDrives: true,
                fields: FILE_FIELDS,
                requestBody: options.contentType !== undefined ? { mimeType: options.contentType } : {},
                media,
              },
              call,
            ),
      );
      return infoOf(path, response.data);
    });
  }

  async list(prefix: string, options: { cursor?: string; limit: number }, ctx: AdapterCallContext): Promise<{ items: FileInfo[]; next?: string }> {
    stopIfAborted(ctx);
    // The folder part of the prefix. A prefix is plain text, so `a/b` matches `a/b.txt` and `a/b/c.txt`.
    const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    const start = await this.#folder([...this.#root, ...(base === '' ? [] : base.slice(0, -1).split('/'))], false, ctx);
    if (start === null) return { items: [] };

    // Each file below the prefix after the cursor. Two files with one path give one item.
    const found = new Map<string, DriveFile>();
    const walk = async (folderId: string, rel: string): Promise<void> => {
      for (const child of await this.#children(folderId, {}, ctx)) {
        const name = child.name ?? '';
        const path = `${rel}${name}`;
        // A name with "/" or a name that fails the path checks cannot reach `get`, so the list leaves it out.
        if (name.includes('/') || pathProblem(path) !== null) continue;
        if (child.mimeType === FOLDER_TYPE) {
          if (`${path}/`.startsWith(prefix) || prefix.startsWith(`${path}/`)) await walk(child.id!, `${path}/`);
          continue;
        }
        // The adapter cannot read a Google file other than a Doc, a Sheet or a Slide.
        if (child.mimeType?.startsWith(GOOGLE_TYPE_PREFIX) === true && !PDF_EXPORT_TYPES.has(child.mimeType)) continue;
        if (!path.startsWith(prefix) || (options.cursor !== undefined && path <= options.cursor)) continue;
        if (!found.has(path)) found.set(path, child);
      }
    };
    await walk(start, base);

    // Code-unit order, as the cursor is the last path of the previous page.
    const paths = [...found.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const page = paths.slice(0, options.limit);
    const items = page.map((path) => infoOf(path, found.get(path)!));
    return paths.length > page.length ? { items, next: page.at(-1)! } : { items };
  }

  /** Moves the file to the trash of the shared drive. Drive deletes it from the trash after 30 days. */
  async delete(path: string, ctx: AdapterCallContext): Promise<void> {
    stopIfAborted(ctx);
    const { folders, name } = this.#split(path);
    await this.#serial(`file:${path}`, async () => {
      const parent = await this.#folder(folders, false, ctx);
      if (parent === null) return;
      const file = await this.#onlyFile(parent, name, path, ctx);
      if (file === null) return;
      try {
        await this.#client().files.update(
          { fileId: file.id!, supportsAllDrives: true, requestBody: { trashed: true } },
          { signal: ctx.signal, retry: false },
        );
      } catch (error) {
        const failure = toDriveError(error, ctx.signal);
        if (failure.code !== 'not_found') throw failure;
      }
    });
  }

  /** The folders and the file name of a path, below the root folder. */
  #split(path: string): { folders: string[]; name: string } {
    const segments = path.split('/');
    const name = segments.pop()!;
    return { folders: [...this.#root, ...segments], name };
  }

  #client(): drive_v3.Drive {
    if (this.#api === null) throw new ZelkovaError('internal', 'The Google Drive adapter is not open.');
    return this.#api;
  }

  /** The ID of the shared drive. If `open` did not find it, the adapter finds it now. */
  async #drive(ctx: AdapterCallContext): Promise<string> {
    if (this.#driveId === null) {
      const api = this.#client();
      this.#driveId = await this.#request(ctx, () => this.#findDrive(api, ctx.signal));
    }
    return this.#driveId;
  }

  /**
   * Finds the shared drive by its ID, or else by its name.
   * @throws {ZelkovaError} `source_unavailable` if the service account sees no such shared
   *   drive. `conflict` if it sees two shared drives with the name.
   */
  async #findDrive(api: drive_v3.Drive, signal: AbortSignal | undefined): Promise<string> {
    const call = { retry: false, ...(signal !== undefined ? { signal } : {}) };
    if (/^[A-Za-z0-9_-]{10,}$/.test(this.#sharedDrive)) {
      try {
        const found = await api.drives.get({ driveId: this.#sharedDrive, fields: 'id' }, call);
        if (found.data.id) return found.data.id;
      } catch (error) {
        const failure = toDriveError(error, signal);
        if (failure.code !== 'not_found' && failure.code !== 'invalid_input') throw failure;
      }
    }
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await api.drives.list(
        { q: `name = ${quote(this.#sharedDrive)}`, pageSize: 100, fields: 'nextPageToken,drives(id,name)', ...(pageToken ? { pageToken } : {}) },
        call,
      );
      for (const drive of page.data.drives ?? []) if (drive.name === this.#sharedDrive && drive.id) ids.push(drive.id);
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken !== undefined);
    if (ids.length === 0) {
      throw new ZelkovaError(
        'source_unavailable',
        `The service account sees no shared drive "${this.#sharedDrive}". Add the service account to the shared drive as a member.`,
        { reason: 'shared_drive_not_found' },
      );
    }
    if (ids.length > 1) {
      throw new ZelkovaError('conflict', `The service account sees ${ids.length} shared drives with the name "${this.#sharedDrive}". Use the ID of the shared drive.`, {
        reason: 'duplicate_shared_drive',
      });
    }
    return ids[0]!;
  }

  /**
   * The ID of the folder that the names give, from the top of the shared drive. If a
   * folder does not exist, the result is `null`. With `create`, the adapter creates it.
   * @throws {ZelkovaError} `conflict` if a folder holds two folders with one of the names.
   */
  async #folder(names: readonly string[], create: boolean, ctx: AdapterCallContext): Promise<string | null> {
    // The ID of a shared drive is also the ID of its top folder.
    let parent = await this.#drive(ctx);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]!;
      const where = names.slice(0, i + 1).join('/');
      const find = async (): Promise<string | null> => {
        const found = await this.#children(parent, { name, kind: 'folder' }, ctx);
        if (found.length > 1) throw duplicate(where, 'folders');
        return found[0]?.id ?? null;
      };
      let id = await find();
      if (id === null && !create) return null;
      if (id === null) {
        const holder = parent;
        // One adapter creates one folder at a time for each name, so two calls do not make two folders.
        id = await this.#serial(`folder:${holder}/${name}`, async () => {
          const again = await find();
          if (again !== null) return again;
          const made = await this.#request(ctx, () =>
            this.#client().files.create(
              { supportsAllDrives: true, fields: 'id', requestBody: { name, mimeType: FOLDER_TYPE, parents: [holder] } },
              { signal: ctx.signal, retry: false },
            ),
          );
          return made.data.id!;
        });
      }
      parent = id;
    }
    return parent;
  }

  /**
   * The one file with the name in the folder, or `null`.
   * @throws {ZelkovaError} `conflict` if the folder holds two files with the name.
   */
  async #onlyFile(parent: string, name: string, path: string, ctx: AdapterCallContext): Promise<DriveFile | null> {
    const found = await this.#children(parent, { name, kind: 'file' }, ctx);
    if (found.length > 1) throw duplicate(path, 'files');
    return found[0] ?? null;
  }

  /** Each item in the folder that is not in the trash, with all the pages of the search. */
  async #children(parent: string, filter: { name?: string; kind?: 'file' | 'folder' }, ctx: AdapterCallContext): Promise<DriveFile[]> {
    const driveId = await this.#drive(ctx);
    const terms = [`${quote(parent)} in parents`, 'trashed = false'];
    if (filter.name !== undefined) terms.push(`name = ${quote(filter.name)}`);
    if (filter.kind === 'folder') terms.push(`mimeType = ${quote(FOLDER_TYPE)}`);
    if (filter.kind === 'file') terms.push(`mimeType != ${quote(FOLDER_TYPE)}`);
    const items: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      stopIfAborted(ctx);
      const page = await this.#request(ctx, () =>
        this.#client().files.list(
          {
            corpora: 'drive',
            driveId,
            includeItemsFromAllDrives: true,
            supportsAllDrives: true,
            q: terms.join(' and '),
            pageSize: 1000,
            fields: `nextPageToken,files(${FILE_FIELDS})`,
            ...(pageToken !== undefined ? { pageToken } : {}),
          },
          { signal: ctx.signal, retry: false },
        ),
      );
      // Drive compares names without regard to case. The adapter keeps the exact name only.
      for (const file of page.data.files ?? []) if (filter.name === undefined || file.name === filter.name) items.push(file);
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken !== undefined);
    return items;
  }

  /** Runs one call of the Drive client, and turns its error into a contract error. */
  async #request<T>(ctx: AdapterCallContext, call: () => Promise<T>): Promise<T> {
    stopIfAborted(ctx);
    try {
      return await call();
    } catch (error) {
      throw toDriveError(error, ctx.signal);
    }
  }

  /** Runs `work` after each earlier call with the same key. */
  async #serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.#queues.get(key) === tail) this.#queues.delete(key);
    }
  }
}

/**
 * Reads the JSON key of a service account. The error holds no part of the credential.
 * @throws {ZelkovaError} `source_unavailable` with `details.reason = 'credential_rejected'`
 *   if the credential is not the JSON key of a service account.
 */
function readKey(credential: string | null): ServiceAccountKey {
  const rejected = (problem: string): ZelkovaError =>
    new ZelkovaError('source_unavailable', `The Google Drive credential is not a service account key: ${problem}`, { reason: 'credential_rejected' });
  if (credential === null || credential.trim() === '') throw rejected('the secret is empty.');
  let key: unknown;
  try {
    key = JSON.parse(credential);
  } catch {
    // The error of JSON.parse can quote a part of the text, so the adapter does not keep it.
    throw rejected('the secret is not JSON.');
  }
  const value = key as Partial<ServiceAccountKey> & { type?: unknown } | null;
  if (typeof value !== 'object' || value === null || value.type !== 'service_account') throw rejected('the JSON has no "type": "service_account".');
  if (typeof value.client_email !== 'string' || value.client_email === '') throw rejected('the JSON has no "client_email".');
  if (typeof value.private_key !== 'string') throw rejected('the JSON has no "private_key".');
  try {
    createPrivateKey(value.private_key);
  } catch {
    throw rejected('the "private_key" is not a private key.');
  }
  return { client_email: value.client_email, private_key: value.private_key };
}

/** A string literal of the Drive search language. */
function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function infoOf(path: string, file: DriveFile): FileInfo {
  const exported = PDF_EXPORT_TYPES.has(file.mimeType ?? '');
  return {
    path,
    // Drive has no size for a Google file. A list shows 0, and `get` gives the size of the PDF.
    size: file.size !== undefined && file.size !== null ? Number(file.size) : 0,
    contentType: exported ? PDF : (file.mimeType ?? null),
    modifiedAt: file.modifiedTime ?? new Date(0).toISOString(),
    // Drive increases the version at each change of the file.
    etag: file.id && file.version ? `${file.id}:${file.version}` : null,
  };
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  if (typeof data === 'string') return new TextEncoder().encode(data);
  throw new ZelkovaError('internal', 'Google Drive sent a body that is not bytes.');
}

function duplicate(path: string, what: 'files' | 'folders'): ZelkovaError {
  return new ZelkovaError(
    'conflict',
    `Google Drive has two or more ${what} with the path "${path}". Remove or rename the extra ${what === 'files' ? 'file' : 'folder'} in Drive.`,
    { reason: what === 'files' ? 'duplicate_file' : 'duplicate_folder' },
  );
}

function stopIfAborted(ctx: AdapterCallContext): void {
  if (ctx.signal.aborted) throw new ZelkovaError('cancelled', 'The call stopped, because its signal aborted.');
}
