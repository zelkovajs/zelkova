import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto';

/** One item of the fake shared drive or of the fake My Drive: a file, a folder or a Google file. */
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
  /** A person made the item in the Drive UI. A token of the `drive.file` scope does not see it. */
  byPerson: boolean;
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
 *
 * The fake has one shared drive and one My Drive. It accepts two kinds of credential:
 * a service account key, and the `authorized_user` JSON of a person. A token of the
 * person has the scope `drive.file`, so it does not see an item that a person made in
 * the Drive UI. A service account has no storage quota in My Drive.
 */
export interface FakeDrive {
  /** The fetch function for `GoogleDriveAdapter` options. */
  readonly fetch: typeof fetch;
  /** A service account key that the fake accepts. The test makes a new private key at each run. */
  readonly key: string;
  /** A service account key with a different private key. The token endpoint rejects it. */
  readonly otherKey: string;
  /** The `authorized_user` JSON of a person that the fake accepts. The test makes new secrets at each run. */
  readonly userCredential: string;
  /** An `authorized_user` JSON with a refresh token that the token endpoint does not know. */
  readonly otherUserCredential: string;
  /** The client secret JSON of a "Desktop app" OAuth client, as the Google Cloud console gives it. */
  readonly clientSecretJson: string;
  /** Each access token that the token endpoint gave. */
  readonly accessTokens: string[];
  /** The ID of the shared drive. */
  readonly driveId: string;
  /** The ID of the root folder of My Drive. Drive also accepts the ID `root` for it. */
  readonly myDriveId: string;
  readonly items: Map<string, FakeItem>;
  /** Each request that reached the fake, as method and URL. */
  readonly requests: Array<{ method: string; url: string }>;
  /** Adds an item. With `byPerson`, a person made it in the Drive UI. */
  add(item: { name: string; mimeType: string; parent: string; body?: Uint8Array; pdf?: Uint8Array; byPerson?: boolean }): FakeItem;
  /** The ID of the folder at a path from the top of the shared drive or of My Drive, or `null`. */
  folderAt(path: string, where?: 'shared' | 'my'): string | null;
  /** The person revokes the access of the app. The token endpoint then rejects the refresh token. */
  revoke(): void;
  /**
   * The consent step of the person in the browser. It reads the authorization URL, and
   * returns the URL that the browser opens next: the loopback address with a code.
   */
  consent(authorizationUrl: string): string;
  /** The next Drive call fails with this failure. */
  failNext(failure: FakeFailure): void;
  /** Each Drive call waits this time before it answers. An abort of the signal stops the wait. */
  delay(ms: number): void;
  /** The largest page of a search. A small value tests the pages of the adapter. */
  maxPageSize: number;
}

export const FOLDER = 'application/vnd.google-apps.folder';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

/** A random value in the format of a Google secret. The test makes each one at each run. */
const secret = (prefix: string): string => `${prefix}${randomBytes(24).toString('base64url')}`;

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
  const myDriveId = '0AFakeMyDriveRoot0001';
  const driveName = options.driveName ?? 'Reports';
  const items = new Map<string, FakeItem>();
  /** Each access token, and the kind of the account that got it. */
  const tokens = new Map<string, 'service' | 'person'>();
  const accessTokens: string[] = [];
  const client = { id: `${randomBytes(6).toString('hex')}.apps.googleusercontent.com`, secret: secret('GOCSPX-') };
  const refreshToken = secret('1//');
  let revoked = false;
  /** The codes of the consent step, with the PKCE challenge and the redirect URI of each. */
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  const person = (token: string): string =>
    JSON.stringify({ type: 'authorized_user', client_id: client.id, client_secret: client.secret, refresh_token: token });
  const requests: Array<{ method: string; url: string }> = [];
  const failures: FakeFailure[] = [];
  let delayMs = 0;
  let clock = Date.parse('2026-12-01T00:00:00Z');

  const now = (): string => new Date((clock += 1000)).toISOString();

  const fake: FakeDrive = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => handle(new Request(input, init as RequestInit))) as typeof fetch,
    key: good.json,
    otherKey: other.json,
    userCredential: person(refreshToken),
    otherUserCredential: person(secret('1//')),
    clientSecretJson: JSON.stringify({
      installed: {
        client_id: client.id,
        project_id: 'zelkova-test',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: TOKEN_URL,
        client_secret: client.secret,
        redirect_uris: ['http://localhost'],
      },
    }),
    accessTokens,
    driveId,
    myDriveId,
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
        byPerson: item.byPerson ?? false,
      };
      items.set(made.id, made);
      return made;
    },
    folderAt(path, where = 'shared') {
      let parent = where === 'shared' ? driveId : myDriveId;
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
    revoke() {
      revoked = true;
    },
    consent(authorizationUrl) {
      const url = new URL(authorizationUrl);
      const params = url.searchParams;
      if (`${url.origin}${url.pathname}` !== AUTH_URL) throw new Error(`The fake knows no authorization URL ${url.origin}${url.pathname}.`);
      if (params.get('client_id') !== client.id) throw new Error('The fake knows no such client.');
      if (params.get('response_type') !== 'code' || params.get('access_type') !== 'offline') throw new Error('The fake needs a code for offline access.');
      if (params.get('scope') !== DRIVE_FILE_SCOPE) throw new Error(`The fake grants only the scope drive.file, not ${params.get('scope')}.`);
      if (params.get('code_challenge_method') !== 'S256' || !params.get('code_challenge')) throw new Error('The fake needs a PKCE challenge.');
      const redirectUri = params.get('redirect_uri') ?? '';
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(redirectUri)) throw new Error(`The fake needs a loopback redirect URI, not ${redirectUri}.`);
      const code = secret('4/');
      codes.set(code, { challenge: params.get('code_challenge')!, redirectUri });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      back.searchParams.set('state', params.get('state') ?? '');
      back.searchParams.set('scope', DRIVE_FILE_SCOPE);
      return back.toString();
    },
  };

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    requests.push({ method: request.method, url: request.url });
    if (request.url === TOKEN_URL) return token(request);
    if (url.origin !== 'https://www.googleapis.com') return error(404, 'notFound', 'The fake knows no such host.');

    const auth = request.headers.get('authorization') ?? '';
    const account = tokens.get(auth.replace(/^Bearer /, ''));
    if (account === undefined) return error(401, 'authError', 'Invalid Credentials');
    /** The item, if it exists, is not in the trash and the account sees it. */
    const live = (id: string): FakeItem | undefined => {
      const item = items.get(resolve(decodeURIComponent(id)));
      return item === undefined || item.trashed || (account === 'person' && item.byPerson) ? undefined : item;
    };
    /** A folder that can hold an item: the top of a drive, or a folder that the account sees. */
    const holder = (id: string): boolean => id === driveId || id === myDriveId || live(id)?.mimeType === FOLDER;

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
    if (request.method === 'GET' && path === '/drive/v3/files') return search(params, account);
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
      const given = (meta['parents'] as string[] | undefined)?.[0];
      const parent = given === undefined ? undefined : resolve(given);
      if (parent === undefined || !holder(parent)) return error(404, 'notFound', 'Parent not found.');
      if (account === 'service' && inMyDrive(parent)) {
        return error(403, 'storageQuotaExceeded', 'Service Accounts do not have storage quota.');
      }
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

  /** The ID of an item. Drive accepts `root` for the root folder of My Drive. */
  function resolve(id: string): string {
    return id === 'root' ? myDriveId : id;
  }

  /** True if the folder is the root of My Drive or below it. */
  function inMyDrive(id: string): boolean {
    let at: string | undefined = id;
    while (at !== undefined && at !== driveId) {
      if (at === myDriveId) return true;
      at = items.get(at)?.parent;
    }
    return false;
  }

  function issue(account: 'service' | 'person', extra: Record<string, unknown> = {}): Response {
    const access = `ya29.fake-${randomBytes(24).toString('base64url')}`;
    tokens.set(access, account);
    accessTokens.push(access);
    return json({ access_token: access, expires_in: 3600, token_type: 'Bearer', ...extra });
  }

  function oauthError(status: number, code: string, description: string): Response {
    return new Response(JSON.stringify({ error: code, error_description: description }), { status, headers: { 'content-type': 'application/json' } });
  }

  /** The token endpoint: a refresh token grant, a code grant, or a JWT of a service account. */
  async function token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const grant = form.get('grant_type');
    if (grant === 'refresh_token' || grant === 'authorization_code') {
      if (form.get('client_id') !== client.id || form.get('client_secret') !== client.secret) {
        return oauthError(401, 'invalid_client', 'The OAuth client was not found.');
      }
    }
    if (grant === 'refresh_token') {
      if (revoked || form.get('refresh_token') !== refreshToken) return oauthError(400, 'invalid_grant', 'Token has been expired or revoked.');
      return issue('person', { scope: DRIVE_FILE_SCOPE });
    }
    if (grant === 'authorization_code') {
      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (code === undefined || code.challenge !== challenge || code.redirectUri !== form.get('redirect_uri')) {
        return oauthError(400, 'invalid_grant', 'Bad Request');
      }
      revoked = false;
      return issue('person', { refresh_token: refreshToken, scope: DRIVE_FILE_SCOPE });
    }
    if (grant !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return oauthError(400, 'unsupported_grant_type', 'Invalid grant_type.');
    const assertion = form.get('assertion') ?? '';
    const [header, claims, signature] = assertion.split('.');
    const signed = verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${claims}`),
      createPublicKey(good.publicPem),
      Buffer.from(signature ?? '', 'base64url'),
    );
    const body = JSON.parse(Buffer.from(claims ?? '', 'base64url').toString('utf8')) as { iss?: string; scope?: string };
    if (!signed || body.iss !== email) {
      return oauthError(400, 'invalid_grant', 'Invalid JWT Signature.');
    }
    return issue('service');
  }

  function search(params: URLSearchParams, account: 'service' | 'person'): Response {
    const corpora = params.get('corpora');
    if (corpora === 'drive') {
      if (params.get('driveId') !== driveId) return error(400, 'invalid', 'The fake needs the driveId of the shared drive.');
      if (params.get('supportsAllDrives') !== 'true' || params.get('includeItemsFromAllDrives') !== 'true') {
        return error(400, 'invalid', 'The fake needs supportsAllDrives and includeItemsFromAllDrives.');
      }
    } else if (corpora !== 'user' || params.has('driveId')) {
      return error(400, 'invalid', 'The fake needs corpora=drive with a driveId, or corpora=user without one.');
    }
    const terms = parseQuery(params.get('q') ?? '');
    const matches = [...items.values()]
      .filter((item) => !(account === 'person' && item.byPerson))
      .filter((item) =>
        terms.every((term) => {
          if (term.field === 'parents') return item.parent === resolve(term.value);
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
