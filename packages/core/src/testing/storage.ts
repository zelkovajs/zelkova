import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode } from '../contracts/index.js';
import type { AdapterCallContext, FileAdapter, FileInfo } from '../data/index.js';

/** A call of the adapter under test. */
export type StorageCall = (adapter: FileAdapter, ctx: AdapterCallContext) => Promise<unknown>;

/**
 * The options of `storageAdapterConformance`. SPECS.md, section "Testing module", gives
 * the suite one argument, `make`. These options are additions.
 */
export interface StorageConformanceOptions {
  /** The credential that opens the adapter. Default `null`. */
  credential?: string | null;
  /** A credential that the system rejects. If it is given, `open` with it fails with `source_unavailable`. */
  rejectedCredential?: string;
  /** The prefix of each path that the suite writes. Default `conformance/`. Each test writes below its own sub-prefix. */
  prefix?: string;
  /** A call that runs for some seconds. If it is given, the suite aborts it. */
  slow?: StorageCall;
  /** Calls that fail, and the contract error code of each. */
  errors?: ReadonlyArray<{ name: string; call: StorageCall; code: ErrorCode }>;
}

/** The longest time from an abort to the end of a call. */
const ABORT_LIMIT_MS = 2_000;

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);

/**
 * Registers the storage adapter conformance suite with Vitest.
 *
 * `make` returns a new adapter that is not open. The suite opens each adapter with
 * `options.credential`, and closes it after the test. Each test writes below its own
 * prefix, and deletes its files after the test. The suite checks put then get, paged
 * listing, delete, a missing file as `null`, and path handling. It also checks that an
 * aborted signal stops a call, that errors map to contract errors, and that a rejected
 * credential fails `open` with `source_unavailable`.
 *
 * The paths that the suite gives passed the path checks of the data module, as each
 * path that an adapter receives does.
 */
export function storageAdapterConformance(make: () => Promise<FileAdapter>, options: StorageConformanceOptions = {}): void {
  describe('storage adapter conformance', () => {
    const opened: Array<{ adapter: FileAdapter; written: Set<string> }> = [];
    const base = options.prefix ?? 'conformance/';

    /** An open adapter, a new prefix for the test, and a `put` that records the path for the cleanup. */
    const start = async () => {
      const adapter = await make();
      await adapter.open(options.credential ?? null);
      const written = new Set<string>();
      opened.push({ adapter, written });
      const prefix = `${base}${randomUUID()}/`;
      const put = (path: string, body: Uint8Array, contentType?: string): Promise<FileInfo> => {
        written.add(path);
        return adapter.put(path, body, contentType !== undefined ? { contentType } : {}, context());
      };
      return { adapter, prefix, put };
    };

    const context = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({
      signal,
      idempotencyKey: 'conformance:call',
    });

    const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
      const error = await promise.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error, 'the call must fail').toBeDefined();
      expect(error, 'an adapter must throw a ZelkovaError').toBeInstanceOf(ZelkovaError);
      return error as ZelkovaError;
    };

    /** Each page of a listing, until a page has no `next`. */
    const listAll = async (adapter: FileAdapter, prefix: string, limit: number): Promise<FileInfo[][]> => {
      const pages: FileInfo[][] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 100; i += 1) {
        const page = await adapter.list(prefix, cursor !== undefined ? { cursor, limit } : { limit }, context());
        pages.push(page.items);
        if (page.next === undefined) return pages;
        cursor = page.next;
      }
      throw new Error('The listing did not end after 100 pages.');
    };

    afterEach(async () => {
      for (const { adapter, written } of opened.splice(0)) {
        for (const path of written) await adapter.delete(path, context()).catch(() => undefined);
        await adapter.close();
      }
    });

    it('gets the file that it put', async () => {
      const { adapter, prefix, put } = await start();
      const path = `${prefix}notes/hello.txt`;
      const info = await put(path, text('hello'), 'text/plain');
      expect(info.path).toBe(path);
      expect(info.size).toBe(5);
      expect([null, 'text/plain']).toContain(info.contentType);
      expect(Number.isNaN(Date.parse(info.modifiedAt)), 'modifiedAt must be an ISO 8601 time').toBe(false);
      const file = await adapter.get(path, context());
      expect(file).not.toBeNull();
      expect(file!.path).toBe(path);
      expect(file!.size).toBe(5);
      expect(decode(file!.body)).toBe('hello');
      expect([null, 'text/plain']).toContain(file!.contentType);
    });

    it('keeps each byte of a binary file', async () => {
      const { adapter, prefix, put } = await start();
      const body = Uint8Array.from({ length: 256 }, (_, i) => i);
      await put(`${prefix}bytes.bin`, body, 'application/octet-stream');
      const file = await adapter.get(`${prefix}bytes.bin`, context());
      expect([...file!.body]).toEqual([...body]);
    });

    it('replaces a file when it puts the same path again', async () => {
      const { adapter, prefix, put } = await start();
      await put(`${prefix}report.md`, text('first'));
      await put(`${prefix}report.md`, text('second version'));
      const file = await adapter.get(`${prefix}report.md`, context());
      expect(decode(file!.body)).toBe('second version');
      expect(file!.size).toBe(14);
    });

    it('returns null for a missing file', async () => {
      const { adapter, prefix } = await start();
      await expect(adapter.get(`${prefix}missing.txt`, context())).resolves.toBeNull();
    });

    it('deletes a file, and accepts a delete of a missing file', async () => {
      const { adapter, prefix, put } = await start();
      await put(`${prefix}old.txt`, text('old'));
      await adapter.delete(`${prefix}old.txt`, context());
      await expect(adapter.get(`${prefix}old.txt`, context())).resolves.toBeNull();
      await expect(adapter.delete(`${prefix}old.txt`, context())).resolves.toBeUndefined();
    });

    it('lists the files below a prefix in pages, each file once', async () => {
      const { adapter, prefix, put } = await start();
      const inside = ['a.txt', 'b.txt', 'c.txt', 'd/e.txt', 'd/f.txt'].map((name) => `${prefix}list/${name}`);
      for (const path of inside) await put(path, text(path));
      await put(`${prefix}other/x.txt`, text('outside'));
      const pages = await listAll(adapter, `${prefix}list/`, 2);
      for (const page of pages) expect(page.length).toBeLessThanOrEqual(2);
      const paths = pages.flat().map((item) => item.path);
      expect([...paths].sort()).toEqual([...inside].sort());
      for (const item of pages.flat()) expect(item.size).toBe(text(item.path).byteLength);
    });

    it('lists nothing below a prefix with no files', async () => {
      const { adapter, prefix } = await start();
      const page = await adapter.list(`${prefix}empty/`, { limit: 10 }, context());
      expect(page.items).toEqual([]);
      expect(page.next).toBeUndefined();
    });

    it('keeps each path as it is: spaces, dots, Unicode and deep folders', async () => {
      const { adapter, prefix, put } = await start();
      const names = ['with space.txt', 'a.b/c..d.txt', 'café/résumé.md', '한글/문서.txt', 'x/y/z/w/v.txt', '-dash_under~tilde'];
      const paths = names.map((name) => `${prefix}${name}`);
      for (const path of paths) await put(path, text(path));
      for (const path of paths) {
        const file = await adapter.get(path, context());
        expect(file?.path, path).toBe(path);
        expect(decode(file!.body)).toBe(path);
      }
      const listed = (await listAll(adapter, prefix, 100)).flat().map((item) => item.path);
      expect([...listed].sort()).toEqual([...paths].sort());
    });

    it('stops each call when the signal aborted before the call', async () => {
      const { adapter, prefix } = await start();
      const controller = new AbortController();
      controller.abort();
      const ctx = context(controller.signal);
      const calls: Array<[string, Promise<unknown>]> = [
        ['get', adapter.get(`${prefix}a.txt`, ctx)],
        ['put', adapter.put(`${prefix}a.txt`, text('a'), {}, ctx)],
        ['list', adapter.list(prefix, { limit: 10 }, ctx)],
        ['delete', adapter.delete(`${prefix}a.txt`, ctx)],
      ];
      for (const [name, call] of calls) {
        const error = await failure(call);
        expect(error.code, `the error code of ${name}`).toBe('cancelled');
      }
      await expect(adapter.get(`${prefix}a.txt`, context())).resolves.toBeNull();
    });

    it.skipIf(options.slow === undefined)('stops a long call when the signal aborts', async () => {
      const { adapter, prefix } = await start();
      const controller = new AbortController();
      const call = options.slow!(adapter, context(controller.signal));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      controller.abort();
      const error = await failure(call);
      expect(error.code).toBe('cancelled');
      expect(Date.now() - started).toBeLessThan(ABORT_LIMIT_MS);
      // After the stop, the adapter still runs calls.
      await expect(adapter.get(`${prefix}missing.txt`, context())).resolves.toBeNull();
    });

    it.skipIf((options.errors ?? []).length === 0)('maps each error to a contract error', async () => {
      const { adapter } = await start();
      for (const { name, call, code } of options.errors ?? []) {
        const error = await failure(call(adapter, context()));
        expect(error.code, `the error code of "${name}"`).toBe(code);
      }
    });

    it.skipIf(options.rejectedCredential === undefined)('fails to open with a rejected credential, with source_unavailable', async () => {
      const adapter = await make();
      const error = await failure(adapter.open(options.rejectedCredential!));
      expect(error.code).toBe('source_unavailable');
      await adapter.close();
    });
  });
}
