// Trial 0006: a fake Google Cloud KMS on 127.0.0.1, for the automated checks.
//
// Google gives no emulator for Cloud KMS. This fake answers the two REST methods that
// the provider uses, `:encrypt` and `:decrypt`, with the request and response fields
// of the KMS API v1. It also answers as the metadata server of Compute Engine, Cloud
// Run and GKE, so ADC gets a token from it. Its ciphertext format is its own.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

import { crc32c } from './key-gcp-kms.mjs';

export const FAKE_TOKEN = 'fake-access-token';

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

export async function startFakeKms() {
  const keys = new Map(); // name -> { versions: [{ secret, state }], primary }
  const denied = new Set();
  const faults = []; // 'unavailable' | 'hang' | 'reset' | 'corrupt', one for each next KMS request
  const log = []; // { method, name, status }
  const tokenRequests = [];

  function addKey(name) {
    keys.set(name, { versions: [{ secret: randomBytes(32), state: 'ENABLED' }], primary: 1 });
  }
  function rotate(name) {
    const key = keys.get(name);
    key.versions.push({ secret: randomBytes(32), state: 'ENABLED' });
    key.primary = key.versions.length;
  }
  function setState(name, version, state) {
    keys.get(name).versions[version - 1].state = state;
  }

  function send(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }
  const error = (res, status, code, message) => send(res, status, { error: { code: status, message, status: code } });

  function crcOk(field, bytes, body) {
    return body[field] === undefined || String(crc32c(bytes)) === String(body[field]);
  }

  function encrypt(name, key, body, res) {
    const plaintext = Buffer.from(body.plaintext ?? '', 'base64');
    const aad = Buffer.from(body.additionalAuthenticatedData ?? '', 'base64');
    if (!crcOk('plaintextCrc32c', plaintext, body) || !crcOk('additionalAuthenticatedDataCrc32c', aad, body)) {
      return error(res, 400, 'INVALID_ARGUMENT', 'The checksum in field plaintext_crc32c did not match the data.');
    }
    const version = key.primary;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key.versions[version - 1].secret, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([Buffer.from([version]), nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { status: 200, body: {
      name: `${name}/cryptoKeyVersions/${version}`,
      ciphertext: b64(ciphertext),
      ciphertextCrc32c: String(crc32c(ciphertext)),
      verifiedPlaintextCrc32c: body.plaintextCrc32c !== undefined,
      verifiedAdditionalAuthenticatedDataCrc32c: body.additionalAuthenticatedDataCrc32c !== undefined,
      protectionLevel: 'SOFTWARE',
    } };
  }

  function decrypt(name, key, body, res) {
    const ciphertext = Buffer.from(body.ciphertext ?? '', 'base64');
    const aad = Buffer.from(body.additionalAuthenticatedData ?? '', 'base64');
    if (!crcOk('ciphertextCrc32c', ciphertext, body)) {
      return error(res, 400, 'INVALID_ARGUMENT', 'The checksum in field ciphertext_crc32c did not match the data.');
    }
    const version = ciphertext[0];
    const entry = key.versions[version - 1];
    if (entry === undefined) return error(res, 400, 'INVALID_ARGUMENT', 'Decryption failed: the ciphertext is invalid.');
    if (entry.state !== 'ENABLED') {
      return error(res, 400, 'FAILED_PRECONDITION', `${name}/cryptoKeyVersions/${version} is not enabled, current state is: ${entry.state}.`);
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', entry.secret, ciphertext.subarray(1, 13));
      decipher.setAAD(aad);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(13, ciphertext.length - 16)), decipher.final()]);
      return { status: 200, body: {
        plaintext: b64(plaintext),
        plaintextCrc32c: String(crc32c(plaintext)),
        usedPrimary: version === key.primary,
        protectionLevel: 'SOFTWARE',
      } };
    } catch {
      return error(res, 400, 'INVALID_ARGUMENT', 'Decryption failed: the ciphertext is invalid.');
    }
  }

  function metadata(req, res) {
    if (req.headers['metadata-flavor'] !== 'Google') return error(res, 403, 'FORBIDDEN', 'Missing Metadata-Flavor header.');
    const url = new URL(req.url, 'http://metadata');
    if (url.pathname === '/computeMetadata/v1/instance/service-accounts/default/token') {
      tokenRequests.push(url.searchParams.get('scopes'));
      res.writeHead(200, { 'content-type': 'application/json', 'metadata-flavor': 'Google' });
      return res.end(JSON.stringify({ access_token: FAKE_TOKEN, expires_in: 3599, token_type: 'Bearer' }));
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'metadata-flavor': 'Google' });
    return res.end(url.pathname.endsWith('/project-id') ? 'trial-project' : '');
  }

  const server = createServer((req, res) => {
    if (req.url.startsWith('/computeMetadata/')) return metadata(req, res);
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const match = /^\/v1\/(.+):(encrypt|decrypt)$/.exec(req.url);
      if (req.method !== 'POST' || match === null) return error(res, 404, 'NOT_FOUND', 'No such method.');
      const [, name, method] = match;
      const entry = { method, name, status: 0 };
      log.push(entry);
      const fault = faults.shift();
      if (fault === 'hang') return undefined;
      if (fault === 'reset') return req.socket.destroy();
      if (fault === 'unavailable') { entry.status = 503; return error(res, 503, 'UNAVAILABLE', 'The service is currently unavailable.'); }
      if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
        entry.status = 401;
        return error(res, 401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
      }
      const key = keys.get(name);
      if (denied.has(name) || key === undefined) {
        // KMS gives PERMISSION_DENIED, not NOT_FOUND, for a key that the caller cannot see.
        entry.status = 403;
        return error(res, 403, 'PERMISSION_DENIED', `Permission 'cloudkms.cryptoKeyVersions.useTo${method === 'encrypt' ? 'Encrypt' : 'Decrypt'}' denied on resource '${name}' (or it may not exist).`);
      }
      const body = JSON.parse(raw || '{}');
      const result = method === 'encrypt' ? encrypt(name, key, body, res) : decrypt(name, key, body, res);
      if (result === undefined) { entry.status = res.statusCode; return undefined; }
      if (fault === 'corrupt') {
        const field = method === 'encrypt' ? 'ciphertext' : 'plaintext';
        const bytes = Buffer.from(result.body[field], 'base64');
        bytes[bytes.length - 1] ^= 1;
        result.body[field] = b64(bytes);
      }
      entry.status = result.status;
      return send(res, result.status, result.body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    keys, denied, faults, log, tokenRequests,
    addKey, rotate, setState,
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
