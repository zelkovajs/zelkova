// Trial 0006: a sketch of the package `@zelkovajs/key-gcp-kms`.
//
// The provider keeps the master key in Google Cloud KMS. It calls the KMS REST API
// with `fetch`, and it gets an access token from Application Default Credentials (ADC)
// with `google-auth-library`. It does not use `@google-cloud/kms`.
//
// The provider meets the `MasterKeyProvider` contract of the core:
// `id`, `keyRef`, `wrap(dataKey)` and `unwrap(wrapped)`. It adds `check()` for the
// health check.
import { GoogleAuth } from 'google-auth-library';

export const KMS_SCOPE = 'https://www.googleapis.com/auth/cloudkms';
export const KMS_ENDPOINT = 'https://cloudkms.googleapis.com';
export const ENCRYPTER_ROLE = 'roles/cloudkms.cryptoKeyEncrypterDecrypter';

// The same additional authenticated data as the `env` provider of the core. KMS needs
// the same value at decrypt, so the value must never change.
export const WRAP_AAD = Buffer.from('zelkova|data_keys|wrapped_key', 'utf8');

const KEY_NAME = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

/** A failed KMS call. `retryable` is true for a failure that a second attempt can fix. */
export class KeyServiceError extends Error {
  constructor(message, { retryable, status, attempts, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'KeyServiceError';
    this.retryable = retryable === true;
    this.status = status;
    this.attempts = attempts;
  }
}

// CRC32C (Castagnoli). KMS uses it to find a corruption on the way.
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32c(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Checks a key reference. It must be the resource name of a CryptoKey, not of a key
 * version: `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`.
 */
export function parseKeyRef(ref, setting = 'ZELKOVA_MASTER_KEY_REF') {
  if (typeof ref !== 'string' || ref === '') {
    throw new KeyServiceError(`${setting} is missing. Give the resource name of the KMS key.`);
  }
  if (/\/cryptoKeyVersions\//.test(ref)) {
    throw new KeyServiceError(
      `${setting} names a key version. Give the key without "/cryptoKeyVersions/...": KMS then encrypts with the primary version.`,
    );
  }
  if (!KEY_NAME.test(ref)) {
    throw new KeyServiceError(
      `${setting} is not the resource name of a KMS key. Use projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>.`,
    );
  }
  return ref;
}

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/**
 * Makes a `gcp-kms` master key provider.
 *
 * Each KMS call has a timeout of `timeoutMs`. A call that fails with a retryable
 * failure tries again, up to `attempts` times, with exponential backoff from
 * `baseDelayMs`. All attempts of one call end within `deadlineMs`.
 */
export function createGcpKmsKeyProvider(options) {
  const keyRef = parseKeyRef(options.keyRef, options.setting);
  const endpoint = options.endpoint ?? KMS_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const attempts = options.attempts ?? 4;
  const deadlineMs = options.deadlineMs ?? 30_000;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const auth = options.auth ?? new GoogleAuth({ scopes: KMS_SCOPE });
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  /**
   * Gets an access token from ADC within `limitMs`. A timeout is retryable, because the
   * metadata server or the token endpoint can answer late. Each other failure is not.
   */
  async function token(limitMs) {
    let timer;
    try {
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`no token in ${limitMs} ms`), { name: 'TimeoutError' })), limitMs);
      });
      const value = await Promise.race([auth.getAccessToken(), late]);
      if (typeof value !== 'string' || value === '') throw new Error('ADC gave no access token.');
      return value;
    } catch (error) {
      const timeout = error.name === 'TimeoutError' || /timeout|timed out/i.test(error.message ?? '');
      throw new KeyServiceError(
        `Google Cloud KMS: Application Default Credentials gave no access token: ${error.message}`,
        { retryable: timeout, cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  function failure(method, status, body) {
    const e = body?.error ?? {};
    let message = `Google Cloud KMS ${method} on ${keyRef} failed: HTTP ${status}${e.status ? ` ${e.status}` : ''}`;
    if (e.message) message += `: ${e.message}`;
    if (status === 403) message += ` Give the service account the role ${ENCRYPTER_ROLE} on the key.`;
    return new KeyServiceError(message, { retryable: RETRY_STATUS.has(status), status });
  }

  /** Sends one KMS method. `validate` checks the body, and throws a KeyServiceError. */
  async function call(method, body, validate, limits = {}) {
    const maxAttempts = limits.attempts ?? attempts;
    const started = Date.now();
    let last;
    let attempt = 0;
    while (attempt < maxAttempts) {
      const remaining = deadlineMs - (Date.now() - started);
      if (remaining <= 0) break;
      attempt += 1;
      try {
        const bearer = await token(Math.min(timeoutMs, remaining));
        const limit = Math.max(1, Math.min(timeoutMs, deadlineMs - (Date.now() - started)));
        let response;
        try {
          response = await fetchFn(`${endpoint}/v1/${keyRef}:${method}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(limit),
          });
        } catch (error) {
          const code = error.cause?.code ? ` (${error.cause.code})` : '';
          const what = error.name === 'TimeoutError' ? `no answer in ${limit} ms` : `${error.message}${code}`;
          throw new KeyServiceError(`Google Cloud KMS ${method} on ${keyRef} failed: ${what}`, { retryable: true, cause: error });
        }
        const json = await response.json().catch(() => ({}));
        if (!response.ok) throw failure(method, response.status, json);
        validate(json);
        return { json, attempts: attempt };
      } catch (error) {
        last = error instanceof KeyServiceError ? error : new KeyServiceError(error.message, { cause: error });
        if (!last.retryable) break;
      }
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * 2 ** (attempt - 1);
        await sleep(Math.min(delay / 2 + Math.random() * (delay / 2), Math.max(0, deadlineMs - (Date.now() - started))));
      }
    }
    last ??= new KeyServiceError(`Google Cloud KMS ${method} on ${keyRef} failed: the deadline of ${deadlineMs} ms passed.`, {
      retryable: true,
    });
    last.attempts = attempt;
    throw last;
  }

  const integrity = (what) =>
    new KeyServiceError(`Google Cloud KMS: the CRC32C of the ${what} does not match. The data changed on the way.`, {
      retryable: true,
    });

  const provider = {
    id: 'gcp-kms',
    keyRef,
    /** What the last KMS call gave. The trial reads it. A real package does not need it. */
    last: null,

    async wrap(dataKey) {
      const { json, attempts: used } = await call(
        'encrypt',
        {
          plaintext: b64(dataKey),
          plaintextCrc32c: String(crc32c(dataKey)),
          additionalAuthenticatedData: b64(WRAP_AAD),
          additionalAuthenticatedDataCrc32c: String(crc32c(WRAP_AAD)),
        },
        (j) => {
          if (j.verifiedPlaintextCrc32c !== true || j.verifiedAdditionalAuthenticatedDataCrc32c !== true) {
            throw integrity('request');
          }
          if (String(crc32c(Buffer.from(j.ciphertext ?? '', 'base64'))) !== String(j.ciphertextCrc32c)) {
            throw integrity('ciphertext');
          }
        },
      );
      provider.last = { method: 'encrypt', version: json.name, protectionLevel: json.protectionLevel, attempts: used };
      return Buffer.from(json.ciphertext, 'base64');
    },

    async unwrap(wrapped) {
      const { json, attempts: used } = await call(
        'decrypt',
        {
          ciphertext: b64(wrapped),
          ciphertextCrc32c: String(crc32c(wrapped)),
          additionalAuthenticatedData: b64(WRAP_AAD),
          additionalAuthenticatedDataCrc32c: String(crc32c(WRAP_AAD)),
        },
        (j) => {
          if (String(crc32c(Buffer.from(j.plaintext ?? '', 'base64'))) !== String(j.plaintextCrc32c)) {
            throw integrity('plaintext');
          }
        },
      );
      provider.last = { method: 'decrypt', usedPrimary: json.usedPrimary, protectionLevel: json.protectionLevel, attempts: used };
      return Buffer.from(json.plaintext, 'base64');
    },

    /**
     * The probe of the health check: one encrypt of one byte, with one attempt. It needs
     * only the role that wrap and unwrap need.
     * @returns 'ok' or 'unavailable'.
     */
    async check() {
      try {
        await call('encrypt', { plaintext: b64(Buffer.alloc(1)) }, () => {}, { attempts: 1 });
        return 'ok';
      } catch {
        return 'unavailable';
      }
    },
  };
  return provider;
}

/**
 * The key provider module: what the core finds in the package. `kind` is the value of
 * `ZELKOVA_MASTER_KEY_PROVIDER`. `create` connects to nothing.
 */
export const keyProvider = {
  kind: 'gcp-kms',
  create({ keyRef, setting }) {
    return createGcpKmsKeyProvider({ keyRef, setting });
  },
};
