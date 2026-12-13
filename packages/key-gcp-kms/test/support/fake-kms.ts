// A fake Google Cloud KMS on 127.0.0.1, for the tests. Google gives no emulator for
// Cloud KMS. The fake answers the two REST methods that the provider uses, `:encrypt`
// and `:decrypt`, with the fields of the KMS API v1. It also answers as the metadata
// server of Compute Engine, Cloud Run and GKE, so ADC gets a token from it. Its
// ciphertext format is its own. `trials/0006-gcp-kms/fake-kms.mjs` is the original.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { crc32c } from '../../src/index.js';

export const FAKE_TOKEN = 'fake-access-token';

/** A fault for the next KMS request: no answer, a reset connection, HTTP 503 or a changed output. */
export type Fault = 'hang' | 'reset' | 'unavailable' | 'corrupt';

interface KeyVersion { secret: Buffer; state: 'ENABLED' | 'DISABLED' }
interface Key { versions: KeyVersion[]; primary: number }
type Body = Record<string, string | undefined>;
type Result = { status: number; body: Record<string, unknown> };

export interface FakeKms {
  endpoint: string;
  /** The host and port, for `GCE_METADATA_HOST`. */
  host: string;
  /** Each KMS request, in order, with its body. */
  log: { method: string; name: string; body: Body }[];
  /** The `scopes` parameter of each token request. */
  tokenRequests: (string | null)[];
  /** The faults for the next KMS requests, one for each request. */
  faults: Fault[];
  /** The keys that the caller cannot use. */
  denied: Set<string>;
  addKey(name: string): void;
  /** Makes a new primary version of the key. */
  rotate(name: string): void;
  setState(name: string, version: number, state: KeyVersion['state']): void;
  close(): Promise<void>;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

export async function startFakeKms(): Promise<FakeKms> {
  const keys = new Map<string, Key>();
  const denied = new Set<string>();
  const faults: Fault[] = [];
  const log: FakeKms['log'] = [];
  const tokenRequests: (string | null)[] = [];

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const error = (status: number, code: string, message: string): Result => ({ status, body: { error: { code: status, message, status: code } } });
  const crcOk = (field: string, bytes: Buffer, body: Body): boolean => body[field] === undefined || String(crc32c(bytes)) === body[field];

  function encrypt(name: string, key: Key, body: Body): Result {
    const plaintext = Buffer.from(body['plaintext'] ?? '', 'base64');
    const aad = Buffer.from(body['additionalAuthenticatedData'] ?? '', 'base64');
    if (!crcOk('plaintextCrc32c', plaintext, body) || !crcOk('additionalAuthenticatedDataCrc32c', aad, body)) {
      return error(400, 'INVALID_ARGUMENT', 'The checksum in field plaintext_crc32c did not match the data.');
    }
    const version = key.primary;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', (key.versions[version - 1] as KeyVersion).secret, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([Buffer.from([version]), nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return {
      status: 200,
      body: {
        name: `${name}/cryptoKeyVersions/${version}`,
        ciphertext: b64(ciphertext),
        ciphertextCrc32c: String(crc32c(ciphertext)),
        verifiedPlaintextCrc32c: body['plaintextCrc32c'] !== undefined,
        verifiedAdditionalAuthenticatedDataCrc32c: body['additionalAuthenticatedDataCrc32c'] !== undefined,
        protectionLevel: 'SOFTWARE',
      },
    };
  }

  function decrypt(name: string, key: Key, body: Body): Result {
    const ciphertext = Buffer.from(body['ciphertext'] ?? '', 'base64');
    const aad = Buffer.from(body['additionalAuthenticatedData'] ?? '', 'base64');
    if (!crcOk('ciphertextCrc32c', ciphertext, body)) {
      return error(400, 'INVALID_ARGUMENT', 'The checksum in field ciphertext_crc32c did not match the data.');
    }
    const version = ciphertext[0] ?? 0;
    const entry = key.versions[version - 1];
    if (entry === undefined) return error(400, 'INVALID_ARGUMENT', 'Decryption failed: the ciphertext is invalid.');
    if (entry.state !== 'ENABLED') {
      return error(400, 'FAILED_PRECONDITION', `${name}/cryptoKeyVersions/${version} is not enabled, current state is: ${entry.state}.`);
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', entry.secret, ciphertext.subarray(1, 13));
      decipher.setAAD(aad);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(13, ciphertext.length - 16)), decipher.final()]);
      return {
        status: 200,
        body: { plaintext: b64(plaintext), plaintextCrc32c: String(crc32c(plaintext)), usedPrimary: version === key.primary, protectionLevel: 'SOFTWARE' },
      };
    } catch {
      return error(400, 'INVALID_ARGUMENT', 'Decryption failed: the ciphertext is invalid.');
    }
  }

  function metadata(req: IncomingMessage, res: ServerResponse): void {
    if (req.headers['metadata-flavor'] !== 'Google') return send(res, 403, { error: 'Missing Metadata-Flavor header.' });
    const url = new URL(req.url ?? '/', 'http://metadata');
    if (url.pathname === '/computeMetadata/v1/instance/service-accounts/default/token') {
      tokenRequests.push(url.searchParams.get('scopes'));
      res.writeHead(200, { 'content-type': 'application/json', 'metadata-flavor': 'Google' });
      res.end(JSON.stringify({ access_token: FAKE_TOKEN, expires_in: 3599, token_type: 'Bearer' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'metadata-flavor': 'Google' });
    res.end(url.pathname.endsWith('/project-id') ? 'fake-project' : '');
  }

  function answer(req: IncomingMessage, raw: string): Result | 'hang' | 'reset' {
    const match = /^\/v1\/(.+):(encrypt|decrypt)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || match === null) return error(404, 'NOT_FOUND', 'No such method.');
    const [, name, method] = match as unknown as [string, string, 'encrypt' | 'decrypt'];
    const body = JSON.parse(raw || '{}') as Body;
    log.push({ method, name, body });
    const fault = faults.shift();
    if (fault === 'hang' || fault === 'reset') return fault;
    if (fault === 'unavailable') return error(503, 'UNAVAILABLE', 'The service is currently unavailable.');
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) return error(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
    const key = keys.get(name);
    if (denied.has(name) || key === undefined) {
      // KMS gives PERMISSION_DENIED, not NOT_FOUND, for a key that the caller cannot see.
      const permission = method === 'encrypt' ? 'Encrypt' : 'Decrypt';
      return error(403, 'PERMISSION_DENIED', `Permission 'cloudkms.cryptoKeyVersions.useTo${permission}' denied on resource '${name}' (or it may not exist).`);
    }
    const result = method === 'encrypt' ? encrypt(name, key, body) : decrypt(name, key, body);
    if (fault === 'corrupt' && result.status === 200) {
      const field = method === 'encrypt' ? 'ciphertext' : 'plaintext';
      const bytes = Buffer.from(result.body[field] as string, 'base64');
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 1;
      result.body[field] = b64(bytes);
    }
    return result;
  }

  const server = createServer((req, res) => {
    if (req.url?.startsWith('/computeMetadata/') === true) return metadata(req, res);
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const result = answer(req, raw);
      if (result === 'hang') return;
      if (result === 'reset') return void req.socket.destroy();
      send(res, result.status, result.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    log,
    tokenRequests,
    faults,
    denied,
    addKey: (name) => void keys.set(name, { versions: [{ secret: randomBytes(32), state: 'ENABLED' }], primary: 1 }),
    rotate(name) {
      const key = keys.get(name) as Key;
      key.versions.push({ secret: randomBytes(32), state: 'ENABLED' });
      key.primary = key.versions.length;
    },
    setState(name, version, state) {
      ((keys.get(name) as Key).versions[version - 1] as KeyVersion).state = state;
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
