import { createServer } from 'node:http';
import type { IncomingMessage as HttpRequest, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { IncomingMessage, OutboxItem, Reply } from './wire.js';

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
  const pending = (after: bigint): OutboxItem[] => outbox.filter((item) => BigInt(item.id) > after && BigInt(item.id) > ackedUpTo);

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
      return error(res, 403, 'permission_denied', 'The outbox takes only the credential of a user adapter, without a platform user.');
    }
    if (req.method === 'GET' && url.pathname === '/v1/adapter/outbox') {
      const afterParam = url.searchParams.get('after');
      const after = afterParam === null ? -1n : BigInt(afterParam);
      const waitMs = Math.min(Number(url.searchParams.get('wait') ?? 0), 30) * 1_000;
      if (pending(after).length === 0 && waitMs > 0) {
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
      const items = pending(after);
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
