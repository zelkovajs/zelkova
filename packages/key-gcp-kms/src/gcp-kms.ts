import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { ErrorCode, KeyProvider, KeyProviderModule } from '@zelkovajs/adapter-kit/contracts';
import { GoogleAuth } from 'google-auth-library';

// The `gcp-kms` key provider. It keeps the master key in Google Cloud KMS. It calls the
// KMS REST API with `fetch`, and it gets an access token from Application Default
// Credentials (ADC) with `google-auth-library`. SPECS.md, section "Shipped adapters",
// part "Google Cloud KMS", and decision record 0006 state the rules.

export const KMS_SCOPE = 'https://www.googleapis.com/auth/cloudkms';
export const KMS_ENDPOINT = 'https://cloudkms.googleapis.com';
export const ENCRYPTER_ROLE = 'roles/cloudkms.cryptoKeyEncrypterDecrypter';

// The same additional authenticated data as the `env` provider of the core. KMS needs
// the same value at decrypt, so the value must never change.
export const WRAP_AAD = Buffer.from('zelkova|data_keys|wrapped_key', 'utf8');

const KEY_NAME = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const DEFAULT_SETTING = 'ZELKOVA_MASTER_KEY_REF';

/** The part of `GoogleAuth` that the provider uses. A test gives its own. */
export interface AccessTokenSource {
  getAccessToken(): Promise<string | null | undefined>;
}

/** The options of `createGcpKmsKeyProvider`. Only `keyRef` is required. */
export interface GcpKmsOptions {
  /** The resource name of the CryptoKey, without a key version. */
  keyRef: string | undefined;
  /** The variable that holds `keyRef`. The messages name it. The default is `ZELKOVA_MASTER_KEY_REF`. */
  setting?: string;
  /** The base URL of the KMS REST API. The default is `https://cloudkms.googleapis.com`. */
  endpoint?: string;
  /** The source of the access token. The default is ADC with the scope of Cloud KMS. */
  auth?: AccessTokenSource;
  /** The limit of one attempt, for the token request and for the KMS request. The default is 10 seconds. */
  timeoutMs?: number;
  /** The most attempts of one call. The default is 4. */
  attempts?: number;
  /** The limit of all the attempts of one call. The default is 30 seconds. */
  deadlineMs?: number;
  /** The first delay before a second attempt. The delay doubles at each attempt. The default is 250 ms. */
  baseDelayMs?: number;
  /** The `fetch` function. The default is the global `fetch`. */
  fetch?: typeof fetch;
}

/** A failed KMS call. `retryable` tells whether a second attempt can succeed. */
class KmsFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code: ErrorCode,
    readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

// CRC32C (Castagnoli). KMS uses it to find data that changed on the way.
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** The CRC32C of `bytes`, as KMS computes it. */
export function crc32c(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Checks a key reference. It must be the resource name of a CryptoKey, not of a key
 * version: `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`.
 * @throws {ZelkovaError} with the code `invalid_input`. The message names `setting`.
 */
export function parseKeyRef(ref: string | undefined, setting = DEFAULT_SETTING): string {
  const refuse = (message: string): ZelkovaError => new ZelkovaError('invalid_input', message, { setting });
  if (ref === undefined || ref === '') {
    throw refuse(`${setting} is missing. Give the resource name of the KMS key.`);
  }
  if (ref.includes('/cryptoKeyVersions/')) {
    throw refuse(`${setting} names a key version. Give the key without "/cryptoKeyVersions/...": KMS then encrypts with the primary version.`);
  }
  if (!KEY_NAME.test(ref)) {
    throw refuse(
      `${setting} is not the resource name of a KMS key. Use projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>.`,
    );
  }
  return ref;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

/** The code of a KMS answer that a second attempt cannot change. */
function codeOfStatus(status: number): ErrorCode {
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  return 'non_retryable';
}

interface KmsAnswer {
  error?: { status?: string; message?: string };
  name?: string;
  ciphertext?: string;
  ciphertextCrc32c?: string;
  plaintext?: string;
  plaintextCrc32c?: string;
  verifiedPlaintextCrc32c?: boolean;
  verifiedAdditionalAuthenticatedDataCrc32c?: boolean;
}

/**
 * Makes a `gcp-kms` key provider. A test gives `endpoint`, `auth` and the limits.
 *
 * Each attempt of a KMS call has a limit of `timeoutMs`. A call with a retryable
 * failure tries again, up to `attempts` times, with exponential backoff from
 * `baseDelayMs` and jitter. All attempts of one call end within `deadlineMs`. A network
 * failure, a timeout, a CRC32C mismatch and HTTP 429, 500, 502, 503 and 504 are
 * retryable. The function connects to nothing.
 * @throws {ZelkovaError} with the code `invalid_input` if `keyRef` is not valid.
 */
export function createGcpKmsKeyProvider(options: GcpKmsOptions): KeyProvider {
  const keyRef = parseKeyRef(options.keyRef, options.setting);
  const endpoint = options.endpoint ?? KMS_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const attempts = options.attempts ?? 4;
  const deadlineMs = options.deadlineMs ?? 30_000;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const auth = options.auth ?? new GoogleAuth({ scopes: KMS_SCOPE });
  const fetchFn = options.fetch ?? fetch;

  /**
   * Gets an access token from ADC within `limitMs`. A timeout is retryable, because the
   * metadata server or the token endpoint can answer late. Each other failure is not.
   */
  async function token(limitMs: number): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new KmsFailure(`no token in ${limitMs} ms`, true, 'source_unavailable')), limitMs);
      });
      const value = await Promise.race([auth.getAccessToken(), late]);
      if (typeof value !== 'string' || value === '') throw new Error('ADC gave no access token.');
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const timeout = error instanceof KmsFailure || /timeout|timed out/i.test(message);
      throw new KmsFailure(
        `Google Cloud KMS: Application Default Credentials gave no access token: ${message}`,
        timeout,
        timeout ? 'source_unavailable' : 'unauthenticated',
        undefined,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  function failure(method: string, status: number, body: KmsAnswer): KmsFailure {
    const e = body.error ?? {};
    let message = `Google Cloud KMS ${method} on ${keyRef} failed: HTTP ${status}${e.status !== undefined ? ` ${e.status}` : ''}`;
    if (e.message !== undefined) message += `: ${e.message}`;
    if (status === 403) message += ` Give the service account the role ${ENCRYPTER_ROLE} on the key.`;
    const retryable = RETRY_STATUS.has(status);
    return new KmsFailure(message, retryable, retryable ? 'source_unavailable' : codeOfStatus(status), status);
  }

  const integrity = (what: string): KmsFailure =>
    new KmsFailure(`Google Cloud KMS: the CRC32C of the ${what} does not match. The data changed on the way.`, true, 'source_unavailable');

  /** Sends one KMS method. `validate` checks the answer, and throws a `KmsFailure`. */
  async function call(
    method: 'encrypt' | 'decrypt',
    body: Record<string, string>,
    validate: (answer: KmsAnswer) => void,
    maxAttempts = attempts,
  ): Promise<KmsAnswer> {
    const started = Date.now();
    const remaining = (): number => deadlineMs - (Date.now() - started);
    let last: KmsFailure | undefined;
    let attempt = 0;
    while (attempt < maxAttempts && remaining() > 0) {
      attempt += 1;
      try {
        const bearer = await token(Math.min(timeoutMs, remaining()));
        const limit = Math.max(1, Math.min(timeoutMs, remaining()));
        let response: Response;
        try {
          response = await fetchFn(`${endpoint}/v1/${keyRef}:${method}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(limit),
          });
        } catch (error) {
          const err = error as Error & { cause?: { code?: string } };
          const code = err.cause?.code !== undefined ? ` (${err.cause.code})` : '';
          const what = err.name === 'TimeoutError' ? `no answer in ${limit} ms` : `${err.message}${code}`;
          throw new KmsFailure(`Google Cloud KMS ${method} on ${keyRef} failed: ${what}`, true, 'source_unavailable', undefined, {
            cause: error,
          });
        }
        const answer = (await response.json().catch(() => ({}))) as KmsAnswer;
        if (!response.ok) throw failure(method, response.status, answer);
        validate(answer);
        return answer;
      } catch (error) {
        last =
          error instanceof KmsFailure
            ? error
            : new KmsFailure(`Google Cloud KMS ${method} on ${keyRef} failed: ${(error as Error).message}`, false, 'internal', undefined, {
                cause: error,
              });
        if (!last.retryable) break;
      }
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * 2 ** (attempt - 1);
        const wait = Math.min(delay / 2 + Math.random() * (delay / 2), Math.max(0, remaining()));
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    last ??= new KmsFailure(`Google Cloud KMS ${method} on ${keyRef} failed: the deadline of ${deadlineMs} ms passed.`, true, 'source_unavailable');
    throw new ZelkovaError(
      last.code,
      last.message,
      { source: 'key-service', attempts: attempt, ...(last.status !== undefined ? { status: last.status } : {}) },
      { cause: last.cause ?? last },
    );
  }

  return {
    id: 'gcp-kms',
    keyRef,

    async wrap(dataKey) {
      const answer = await call(
        'encrypt',
        {
          plaintext: b64(dataKey),
          plaintextCrc32c: String(crc32c(dataKey)),
          additionalAuthenticatedData: b64(WRAP_AAD),
          additionalAuthenticatedDataCrc32c: String(crc32c(WRAP_AAD)),
        },
        (a) => {
          if (a.verifiedPlaintextCrc32c !== true || a.verifiedAdditionalAuthenticatedDataCrc32c !== true) throw integrity('request');
          if (String(crc32c(Buffer.from(a.ciphertext ?? '', 'base64'))) !== String(a.ciphertextCrc32c)) throw integrity('ciphertext');
        },
      );
      return Buffer.from(answer.ciphertext ?? '', 'base64');
    },

    async unwrap(wrapped) {
      const answer = await call(
        'decrypt',
        {
          ciphertext: b64(wrapped),
          ciphertextCrc32c: String(crc32c(wrapped)),
          additionalAuthenticatedData: b64(WRAP_AAD),
          additionalAuthenticatedDataCrc32c: String(crc32c(WRAP_AAD)),
        },
        (a) => {
          if (String(crc32c(Buffer.from(a.plaintext ?? '', 'base64'))) !== String(a.plaintextCrc32c)) throw integrity('plaintext');
        },
      );
      return Buffer.from(answer.plaintext ?? '', 'base64');
    },

    /**
     * The probe of the health check: one encrypt of one byte, with one attempt. It needs
     * only the role that `wrap` and `unwrap` need.
     */
    async check() {
      try {
        await call('encrypt', { plaintext: b64(Buffer.alloc(1)) }, () => {}, 1);
        return 'ok';
      } catch {
        return 'unavailable';
      }
    },
  };
}

/**
 * The key provider module that the core imports from this package. `kind` is the value
 * of `ZELKOVA_MASTER_KEY_PROVIDER`. `create` connects to nothing.
 */
export const keyProvider: KeyProviderModule = {
  kind: 'gcp-kms',
  create: ({ keyRef, setting }) => createGcpKmsKeyProvider({ keyRef, setting }),
};
