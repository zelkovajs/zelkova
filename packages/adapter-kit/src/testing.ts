import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage as HttpRequest, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ZelkovaError } from './errors.js';
import type { KeyProvider } from './key-provider.js';
import type { SecretReadResult, SecretStoreAdapter } from './secret-store.js';
import type { IncomingMessage, OutboxItem, Reply } from './wire.js';

/** The fake key provider of `fakeKeyProvider`. */
export interface FakeKeyProvider extends KeyProvider {
  /** While it is false, each call fails with `source_unavailable`. */
  reachable: boolean;
  /** The number of calls to `wrap`, `unwrap` and `check`, also the failed calls. */
  calls(): number;
}

/**
 * A key provider in the process, for a test. It wraps with AES-256-GCM and a random
 * key, and it makes no network call. With `reachable` false, each call fails with
 * `source_unavailable`, and `check` gives `unavailable`.
 */
export function fakeKeyProvider(options: { id?: string; keyRef?: string } = {}): FakeKeyProvider {
  const key = randomBytes(32);
  let calls = 0;
  const reach = (): void => {
    calls += 1;
    if (!fake.reachable) {
      throw new ZelkovaError('source_unavailable', 'The fake key service is not reachable.', { source: 'key-service' });
    }
  };
  const fake: FakeKeyProvider = {
    id: options.id ?? 'fake',
    keyRef: options.keyRef ?? 'fake-key',
    reachable: true,
    calls: () => calls,
    async wrap(dataKey) {
      reach();
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      return Buffer.concat([nonce, cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]);
    },
    async unwrap(wrapped) {
      reach();
      const decipher = createDecipheriv('aes-256-gcm', key, wrapped.subarray(0, 12));
      decipher.setAuthTag(wrapped.subarray(wrapped.length - 16));
      try {
        return Buffer.concat([decipher.update(wrapped.subarray(12, wrapped.length - 16)), decipher.final()]);
      } catch (error) {
        throw new ZelkovaError('internal', 'The fake key provider cannot unwrap the data key.', undefined, { cause: error });
      }
    },
    async check() {
      try {
        reach();
        return 'ok';
      } catch {
        return 'unavailable';
      }
    },
  };
  return fake;
}

/** The fake secret store of `fakeSecretStore`. */
export interface FakeSecretStore extends SecretStoreAdapter {
  /** While it is false, each call fails with `source_unavailable`. */
  reachable: boolean;
  /** Puts a value for the reference, and changes the revision. */
  set(ref: string, value: string): void;
  /** Removes the value of the reference, and changes the revision. */
  delete(ref: string): void;
  /** The name of each call, `read` or `revision`, in order, also of each failed call. */
  calls(): string[];
}

/**
 * A secret store in the process, for a test. It reads from a map, and a reference is a
 * key of the map. `set` and `delete` change the revision. With `reachable` false, each
 * call fails with `source_unavailable`. The fake makes no network call.
 */
export function fakeSecretStore(values: Record<string, string> = {}): FakeSecretStore {
  const map = new Map(Object.entries(values));
  const calls: string[] = [];
  let revision = 1;
  let status: ReturnType<SecretStoreAdapter['status']> = { state: 'unknown', code: null, at: null };
  const reach = (call: string): void => {
    calls.push(call);
    const at = new Date().toISOString();
    if (!fake.reachable) {
      status = { state: 'unavailable', code: 'source_unavailable', at };
      throw new ZelkovaError('source_unavailable', 'The fake secret store is not reachable.', { source: 'secret-store' });
    }
    status = { state: 'ok', code: null, at };
  };
  const fake: FakeSecretStore = {
    id: 'fake',
    reachable: true,
    set(ref, value) {
      map.set(ref, value);
      revision += 1;
    },
    delete(ref) {
      map.delete(ref);
      revision += 1;
    },
    calls: () => [...calls],
    validate(ref) {
      if (typeof ref !== 'string' || ref === '') {
        throw new ZelkovaError('invalid_input', 'A reference of the fake secret store is a text that is not empty.');
      }
    },
    async read(refs) {
      reach('read');
      const result = new Map<string, SecretReadResult>();
      for (const ref of refs) {
        const value = map.get(ref);
        result.set(
          ref,
          value === undefined
            ? { error: new ZelkovaError('not_found', 'The fake secret store has no value for the reference.', { ref }) }
            : { value },
        );
      }
      return result;
    },
    async revision() {
      reach('revision');
      return `fake-${revision}`;
    },
    status: () => ({ ...status }),
  };
  return fake;
}

export interface FakeZelkova {
  /** The URL of the fake. Give it to the adapter as `url`. */
  url: string;
  /** The credential that the fake accepts. Each other credential gets `401`. */
  credential: string;
  /** Queues the reply to the next message. Without a queued reply, the fake answers with a `message`. */
  reply(r: Reply): void;
  /** Adds an item to the outbox. The `id` must be a decimal number, larger than the `id` of each earlier item. */
  push(item: OutboxItem): void;
  /** Each message that the fake received, in order. */
  received(): Array<{ thread: string; platformUser: string; message: IncomingMessage; verifiedEmail?: string }>;
  /** The `upTo` cursor of each acknowledgement, in order. */
  acked(): string[];
  close(): Promise<void>;
}

/** A local stand-in for Zelkova: scripted replies and outbox items, and a record of what the adapter sent. */
export async function fakeZelkova(): Promise<FakeZelkova> {
  const credential = 'zka_fake_credential';
  const replies: Reply[] = [];
  const outbox: OutboxItem[] = [];
  const received: ReturnType<FakeZelkova['received']> = [];
  const acked: string[] = [];
  let ackedUpTo = -1n;
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const resolve of [...waiters]) resolve();
  };

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const error = (res: ServerResponse, status: number, code: string, message: string): void => json(res, status, { error: { code, message } });
  const bodyOf = async (req: HttpRequest): Promise<unknown> => {
    let text = '';
    for await (const chunk of req) text += String(chunk);
    return JSON.parse(text) as unknown;
  };
  /** As Zelkova does, the fake gives a notice item only to an adapter that asks with `kinds=notice`. */
  const pending = (after: bigint, notices: boolean): OutboxItem[] =>
    outbox.filter((item) => BigInt(item.id) > after && BigInt(item.id) > ackedUpTo && (notices || item.kind !== 'notice'));

  const handle = async (req: HttpRequest, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://fake');
    if (req.headers.authorization !== `Bearer ${credential}`) return error(res, 401, 'unauthenticated', 'The credential is not valid.');
    const platformUser = req.headers['zelkova-platform-user'];
    const chat = /^\/v1\/threads\/([^/]+)\/messages$/.exec(url.pathname);
    if (req.method === 'POST' && chat !== null) {
      if (typeof platformUser !== 'string') return error(res, 403, 'permission_denied', 'The adapter must send Zelkova-Platform-User.');
      const email = req.headers['zelkova-verified-email'];
      const message = (await bodyOf(req)) as IncomingMessage;
      received.push({ thread: decodeURIComponent(chat[1] as string), platformUser, message, ...(typeof email === 'string' && { verifiedEmail: email }) });
      return json(res, 200, replies.shift() ?? { kind: 'message', text: 'Received.' });
    }
    if (url.pathname.startsWith('/v1/adapter/outbox') && platformUser !== undefined) {
      return error(res, 403, 'permission_denied', 'The outbox takes only the credential of a chat service adapter, without a platform user.');
    }
    if (req.method === 'GET' && url.pathname === '/v1/adapter/outbox') {
      const afterParam = url.searchParams.get('after');
      const after = afterParam === null ? -1n : BigInt(afterParam);
      const waitMs = Math.min(Number(url.searchParams.get('wait') ?? 0), 30) * 1_000;
      const notices = (url.searchParams.get('kinds') ?? '').split(',').includes('notice');
      if (pending(after, notices).length === 0 && waitMs > 0) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, waitMs);
          waiters.add(done);
          res.on('close', done);
        });
      }
      const items = pending(after, notices);
      return json(res, 200, { items, cursor: items.at(-1)?.id ?? afterParam });
    }
    if (req.method === 'POST' && url.pathname === '/v1/adapter/outbox/ack') {
      const { upTo } = (await bodyOf(req)) as { upTo: string };
      acked.push(upTo);
      if (BigInt(upTo) > ackedUpTo) ackedUpTo = BigInt(upTo);
      res.writeHead(204).end();
      return;
    }
    error(res, 404, 'not_found', 'The fake has no such route.');
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) error(res, 500, 'internal', String(e));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    credential,
    reply: (r) => void replies.push(r),
    push: (item) => {
      outbox.push(item);
      wake();
    },
    received: () => [...received],
    acked: () => [...acked],
    close: async () => {
      wake();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    },
  };
}
