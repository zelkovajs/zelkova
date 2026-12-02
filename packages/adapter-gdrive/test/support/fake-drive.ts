import { createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto';

/** One item of the fake shared drive: a file, a folder or a Google file. */
export interface FakeItem {
  id: string;
  name: string;
  mimeType: string;
  parent: string;
  trashed: boolean;
  body: Uint8Array;
  modifiedTime: string;
  version: number;
  /** The PDF of a Google file, for an export. */
  pdf?: Uint8Array;
}

/** A failure that the fake gives for the next Drive call, not for the token call. */
export interface FakeFailure {
  status: number;
  reason: string;
  retryAfter?: string;
}

/**
 * An in-process fake of the Drive API v3 and of the Google token endpoint. It answers
 * the calls of the adapter through the `fetch` option, so no call leaves the process.
 * No test calls the real API.
 */
export interface FakeDrive {
  /** The fetch function for `GoogleDriveAdapter` options. */
  readonly fetch: typeof fetch;
  /** A service account key that the fake accepts. The test makes a new private key at each run. */
  readonly key: string;
  /** A service account key with a different private key. The token endpoint rejects it. */
  readonly otherKey: string;
  /** The ID of the shared drive. */
  readonly driveId: string;
  readonly items: Map<string, FakeItem>;
  /** Each request that reached the fake, as method and URL. */
  readonly requests: Array<{ method: string; url: string }>;
  /** Adds an item, as a person who uses the Drive UI does. */
  add(item: { name: string; mimeType: string; parent: string; body?: Uint8Array; pdf?: Uint8Array }): FakeItem;
  /** The ID of the folder at a path from the top of the shared drive, or `null`. */
  folderAt(path: string): string | null;
  /** The next Drive call fails with this failure. */
  failNext(failure: FakeFailure): void;
  /** Each Drive call waits this time before it answers. An abort of the signal stops the wait. */
  delay(ms: number): void;
  /** The largest page of a search. A small value tests the pages of the adapter. */
  maxPageSize: number;
}

export const FOLDER = 'application/vnd.google-apps.folder';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Makes a key in the format of a JSON key from the Google Cloud console. */
function makeKey(email: string): { json: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = JSON.stringify({
    type: 'service_account',
    project_id: 'zelkova-test',
    private_key_id: randomUUID().replace(/-/g, ''),
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: email,
    client_id: '100000000000000000000',
    token_uri: TOKEN_URL,
  });
  return { json, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

export function createFakeDrive(options: { driveName?: string } = {}): FakeDrive {
  const email = 'zelkova@zelkova-test.iam.gserviceaccount.com';
  const good = makeKey(email);
  const other = makeKey(email);
  const driveId = '0AFakeSharedDrive0001';
  const driveName = options.driveName ?? 'Reports';
  const items = new Map<string, FakeItem>();
  const tokens = new Set<string>();
  const requests: Array<{ method: string; url: string }> = [];
  const failures: FakeFailure[] = [];
  let delayMs = 0;
  let clock = Date.parse('2026-12-01T00:00:00Z');

  const now = (): string => new Date((clock += 1000)).toISOString();

  const fake: FakeDrive = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => handle(new Request(input, init as RequestInit))) as typeof fetch,
    key: good.json,
    otherKey: other.json,
    driveId,
    items,
    requests,
    maxPageSize: 1000,
    add(item) {
      const made: FakeItem = {
        id: `f${randomUUID().replace(/-/g, '')}`,
        name: item.name,
        mimeType: item.mimeType,
        parent: item.parent,
        trashed: false,
        body: item.body ?? new Uint8Array(),
        modifiedTime: now(),
        version: 1,
        ...(item.pdf !== undefined ? { pdf: item.pdf } : {}),
      };
      items.set(made.id, made);
      return made;
    },
    folderAt(path) {
      let parent = driveId;
      for (const name of path.split('/').filter((part) => part !== '')) {
        const found = [...items.values()].find((item) => item.parent === parent && item.name === name && item.mimeType === FOLDER && !item.trashed);
        if (found === undefined) return null;
        parent = found.id;
      }
      return parent;
    },
    failNext(failure) {
      failures.push(failure);
    },
    delay(ms) {
      delayMs = ms;
    },
  };

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    requests.push({ method: request.method, url: request.url });
    if (request.url === TOKEN_URL) return token(request);
    if (url.origin !== 'https://www.googleapis.com') return error(404, 'notFound', 'The fake knows no such host.');

    const auth = request.headers.get('authorization') ?? '';
    if (!tokens.has(auth.replace(/^Bearer /, ''))) return error(401, 'authError', 'Invalid Credentials');

    if (delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        request.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }
    const failure = failures.shift();
    if (failure !== undefined) return error(failure.status, failure.reason, `The fake failed: ${failure.reason}`, failure.retryAfter);

    const path = url.pathname;
    const params = url.searchParams;
    let match: RegExpExecArray | null;

    if (request.method === 'GET' && (match = /^\/drive\/v3\/drives\/([^/]+)$/.exec(path))) {
      if (decodeURIComponent(match[1]!) !== driveId) return error(404, 'notFound', 'Shared drive not found.');
      return json({ id: driveId, name: driveName });
    }
    if (request.method === 'GET' && path === '/drive/v3/drives') {
      const q = parseQuery(params.get('q') ?? '');
      const name = q.find((term) => term.field === 'name')?.value;
      return json({ drives: name === undefined || name === driveName ? [{ id: driveId, name: driveName }] : [] });
    }
    if (request.method === 'GET' && path === '/drive/v3/files') return search(params);
    if (request.method === 'GET' && (match = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path))) {
      const item = live(match[1]!);
      if (item === undefined || item.pdf === undefined) return error(404, 'notFound', 'File not found.');
      if (params.get('mimeType') !== 'application/pdf') return error(400, 'badRequest', 'The fake exports PDF only.');
      return new Response(Buffer.from(item.pdf), { headers: { 'content-type': 'application/pdf' } });
    }
    if (request.method === 'GET' && (match = /^\/drive\/v3\/files\/([^/]+)$/.exec(path))) {
      const item = live(match[1]!);
      if (item === undefined || params.get('supportsAllDrives') !== 'true') return error(404, 'notFound', 'File not found.');
      if (params.get('alt') !== 'media') return json(metadata(item));
      if (item.mimeType.startsWith('application/vnd.google-apps.')) return error(403, 'fileNotDownloadable', 'Use the export.');
      return new Response(Buffer.from(item.body), { headers: { 'content-type': item.mimeType } });
    }
    if (request.method === 'POST' && (path === '/upload/drive/v3/files' || path === '/drive/v3/files')) {
      if (params.get('supportsAllDrives') !== 'true') return error(404, 'notFound', 'File not found.');
      const { meta, body } = await readUpload(request);
      const parent = (meta['parents'] as string[] | undefined)?.[0];
      if (parent === undefined || (parent !== driveId && live(parent)?.mimeType !== FOLDER)) return error(404, 'notFound', 'Parent not found.');
      const item = fake.add({
        name: String(meta['name']),
        mimeType: String(meta['mimeType'] ?? body.type ?? 'application/octet-stream'),
        parent,
        body: body.bytes,
      });
      return json(metadata(item));
    }
    if (request.method === 'PATCH' && (match = /^\/(upload\/)?drive\/v3\/files\/([^/]+)$/.exec(path))) {
      const item = live(match[2]!);
      if (item === undefined || params.get('supportsAllDrives') !== 'true') return error(404, 'notFound', 'File not found.');
      const { meta, body } = await readUpload(request);
      if (meta['trashed'] === true) item.trashed = true;
      if (typeof meta['mimeType'] === 'string') item.mimeType = meta['mimeType'];
      if (match[1] !== undefined) item.body = body.bytes;
      item.version += 1;
      item.modifiedTime = now();
      return json(metadata(item));
    }
    return error(404, 'notFound', `The fake has no route ${request.method} ${path}.`);
  }

  /** The token endpoint: it checks the signature of the JWT with the public key of the good key. */
  async function token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const assertion = form.get('assertion') ?? '';
    const [header, claims, signature] = assertion.split('.');
    const signed = verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${claims}`),
      createPublicKey(good.publicPem),
      Buffer.from(signature ?? '', 'base64url'),
    );
    const body = JSON.parse(Buffer.from(claims ?? '', 'base64url').toString('utf8')) as { iss?: string; scope?: string };
    if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !signed || body.iss !== email) {
      return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    const access = `ya29.fake-${randomUUID()}`;
    tokens.add(access);
    return json({ access_token: access, expires_in: 3600, token_type: 'Bearer' });
  }

  function search(params: URLSearchParams): Response {
    if (params.get('corpora') !== 'drive' || params.get('driveId') !== driveId) return error(400, 'invalid', 'The fake needs corpora=drive and driveId.');
    if (params.get('supportsAllDrives') !== 'true' || params.get('includeItemsFromAllDrives') !== 'true') {
      return error(400, 'invalid', 'The fake needs supportsAllDrives and includeItemsFromAllDrives.');
    }
    const terms = parseQuery(params.get('q') ?? '');
    const matches = [...items.values()]
      .filter((item) =>
        terms.every((term) => {
          if (term.field === 'parents') return item.parent === term.value;
          if (term.field === 'trashed') return String(item.trashed) === term.value;
          // Drive compares names without regard to case.
          if (term.field === 'name') return item.name.toLowerCase() === term.value.toLowerCase();
          if (term.field === 'mimeType') return term.op === '=' ? item.mimeType === term.value : item.mimeType !== term.value;
          return false;
        }),
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    const size = Math.min(Number(params.get('pageSize') ?? 100), fake.maxPageSize);
    const start = Number(params.get('pageToken') ?? 0);
    const page = matches.slice(start, start + size);
    const next = start + size < matches.length ? String(start + size) : undefined;
    return json({ files: page.map(metadata), ...(next !== undefined ? { nextPageToken: next } : {}) });
  }

  function live(id: string): FakeItem | undefined {
    const item = items.get(decodeURIComponent(id));
    return item === undefined || item.trashed ? undefined : item;
  }

  return fake;
}

function metadata(item: FakeItem): Record<string, unknown> {
  return {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    modifiedTime: item.modifiedTime,
    version: String(item.version),
    // Drive has no size for a folder or a Google file. It sends int64 values as strings.
    ...(item.mimeType.startsWith('application/vnd.google-apps.') ? {} : { size: String(item.body.byteLength) }),
  };
}

interface QueryTerm {
  field: string;
  op: string;
  value: string;
}

/** Reads the subset of the Drive search language that the adapter writes. */
function parseQuery(q: string): QueryTerm[] {
  const terms: QueryTerm[] = [];
  let rest = q.trim();
  const literal = (): string => {
    let value = '';
    let i = 1;
    for (; i < rest.length && rest[i] !== "'"; i += 1) {
      if (rest[i] === '\\') i += 1;
      value += rest[i];
    }
    rest = rest.slice(i + 1).trim();
    return value;
  };
  while (rest !== '') {
    let match: RegExpExecArray | null;
    if (rest.startsWith("'")) {
      const value = literal();
      if (!rest.startsWith('in parents')) throw new Error(`The fake cannot read the query ${q}`);
      rest = rest.slice('in parents'.length).trim();
      terms.push({ field: 'parents', op: 'in', value });
    } else if ((match = /^(name|mimeType)\s*(=|!=)\s*/.exec(rest))) {
      rest = rest.slice(match[0].length);
      terms.push({ field: match[1]!, op: match[2]!, value: literal() });
    } else if ((match = /^trashed\s*=\s*(true|false)/.exec(rest))) {
      rest = rest.slice(match[0].length).trim();
      terms.push({ field: 'trashed', op: '=', value: match[1]! });
    } else {
      throw new Error(`The fake cannot read the query ${q}`);
    }
    if (rest.startsWith('and ')) rest = rest.slice(4).trim();
  }
  return terms;
}

/** The metadata and the media of a request body: JSON, or multipart/related, or nothing. */
async function readUpload(request: Request): Promise<{ meta: Record<string, unknown>; body: { bytes: Uint8Array; type?: string } }> {
  const type = request.headers.get('content-type') ?? '';
  const raw = Buffer.from(await request.arrayBuffer());
  const boundary = /boundary=([^;]+)/.exec(type)?.[1];
  if (boundary === undefined) {
    return { meta: raw.length > 0 && type.includes('json') ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {}, body: { bytes: new Uint8Array() } };
  }
  const parts: Array<{ type: string; bytes: Buffer }> = [];
  const marker = Buffer.from(`--${boundary}`);
  let at = raw.indexOf(marker);
  while (at !== -1) {
    const start = at + marker.length;
    if (raw.subarray(start, start + 2).toString() === '--') break;
    const next = raw.indexOf(marker, start);
    const part = raw.subarray(start, next === -1 ? raw.length : next);
    const split = part.indexOf('\r\n\r\n');
    const headers = part.subarray(0, split).toString('utf8');
    let bytes = part.subarray(split + 4);
    if (bytes.subarray(-2).toString() === '\r\n') bytes = bytes.subarray(0, -2);
    parts.push({ type: /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1] ?? '', bytes });
    at = next;
  }
  const meta = JSON.parse(parts[0]?.bytes.toString('utf8') ?? '{}') as Record<string, unknown>;
  return { meta, body: { bytes: new Uint8Array(parts[1]?.bytes ?? []), type: parts[1]?.type } };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, reason: string, message: string, retryAfter?: string): Response {
  return new Response(JSON.stringify({ error: { code: status, message, errors: [{ domain: 'global', reason, message }] } }), {
    status,
    headers: { 'content-type': 'application/json', ...(retryAfter !== undefined ? { 'retry-after': retryAfter } : {}) },
  });
}
