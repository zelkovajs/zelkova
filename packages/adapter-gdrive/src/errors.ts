import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';

/**
 * The OAuth error codes of the token endpoint that tell that Google rejected the
 * credential. A revoked or expired refresh token gives `invalid_grant`.
 */
const KEY_REJECTED = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'access_denied']);

/** The Drive error reasons that tell that Drive limited the rate of calls. */
const RATE_LIMITED = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

/** Node.js error codes that tell that the server is not reachable. */
const UNREACHABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT']);

/** The parts of a gaxios error that the map reads. */
interface HttpFailure {
  name?: string;
  code?: unknown;
  status?: number;
  config?: unknown;
  response?: { status?: number; headers?: Headers | Record<string, unknown>; data?: unknown };
}

/** The body of an error of the Drive API or of the token endpoint. */
interface ErrorBody {
  error?: string | { code?: number; message?: string; status?: string; errors?: Array<{ reason?: string; message?: string }> };
  error_description?: string;
}

/**
 * Turns an error of the Drive client into a contract error, with the rules of SPECS.md,
 * section "Shipped adapters", part "Google Drive".
 *
 * - A rejected credential is `source_unavailable` with `details.reason = 'credential_rejected'`.
 *   A revoked refresh token is one.
 * - A throttle is `rate_limited`, with `details.retryAfter` if Drive sends `Retry-After`.
 * - A missing file is `not_found`. The adapter turns it into `null` where the contract asks for that.
 * - An abort of the signal is `cancelled`.
 * - A full storage quota is `source_unavailable` with `details.reason = 'storage_quota_exceeded'`.
 * - A server error or a network error is `source_unavailable`.
 * - `408` is `source_unavailable` with `details.reason = 'request_timeout'`. The step retries it.
 *
 * The message holds no part of the credential. The error does not keep a gaxios error as
 * its cause: the request of that error can hold the refresh token or the client secret.
 */
export function toDriveError(error: unknown, signal?: AbortSignal): ZelkovaError {
  if (error instanceof ZelkovaError) return error;
  const failure = (error ?? {}) as HttpFailure;
  // A gaxios error has a `config` with the request. The default redactor of gaxios does not hide a refresh token.
  const cause = failure.config !== undefined ? undefined : error;
  const options = cause !== undefined ? { cause } : undefined;
  if (signal?.aborted === true || failure.name === 'AbortError') {
    return new ZelkovaError('cancelled', 'The Google Drive call stopped, because its signal aborted.', undefined, options);
  }

  const status = failure.response?.status ?? failure.status;
  const body = (failure.response?.data ?? {}) as ErrorBody;
  const oauth = typeof body.error === 'string' ? body.error : undefined;
  const apiError = typeof body.error === 'object' ? body.error : undefined;
  const reason = apiError?.errors?.[0]?.reason ?? apiError?.status;
  const text = apiError?.message ?? body.error_description ?? (error instanceof Error ? error.message : String(error));
  const vendor = { status: status ?? null, ...(reason !== undefined ? { driveReason: reason } : oauth !== undefined ? { driveReason: oauth } : {}) };
  const make = (code: ZelkovaError['code'], message: string, details: Record<string, unknown> = {}): ZelkovaError =>
    new ZelkovaError(code, message, { ...vendor, ...details }, options);

  if ((oauth !== undefined && KEY_REJECTED.has(oauth)) || status === 401) {
    return make('source_unavailable', 'Google rejected the credential. Make a new service account key, or run the login command again.', {
      reason: 'credential_rejected',
    });
  }
  if (status === 429 || (reason !== undefined && RATE_LIMITED.has(reason))) {
    const seconds = retryAfterSeconds(failure.response?.headers);
    return make('rate_limited', 'Google Drive limited the rate of calls.', seconds !== undefined ? { retryAfter: `${seconds}s` } : {});
  }
  if (status === 404) return make('not_found', `Google Drive did not find the item: ${text}`);
  if (status === 403 && reason === 'exportSizeLimitExceeded') {
    return make('invalid_input', 'The Google file is too large for an export to PDF.', { reason: 'export_too_large' });
  }
  if (status === 403 && reason === 'storageQuotaExceeded') {
    return make('source_unavailable', 'The Google Drive storage of the account is full. Free some space, or get more storage.', {
      reason: 'storage_quota_exceeded',
    });
  }
  if (status === 403) {
    return make('source_unavailable', `Google Drive refused the call: ${text}`, { reason: 'access_refused' });
  }
  if (status === 408) return make('source_unavailable', 'Google Drive did not get the request in time.', { reason: 'request_timeout' });
  if (status !== undefined && status >= 500) {
    return make('source_unavailable', `Google Drive failed with status ${status}.`, { reason: 'server_error' });
  }
  if (status === 400) return make('invalid_input', `Google Drive refused the request: ${text}`);
  if (status === undefined && typeof failure.code === 'string' && UNREACHABLE.has(failure.code)) {
    return make('source_unavailable', 'Google Drive is not reachable.', { reason: 'unreachable' });
  }
  if (status === undefined && error instanceof TypeError) {
    // Fetch throws a TypeError for a network failure.
    return make('source_unavailable', 'Google Drive is not reachable.', { reason: 'unreachable' });
  }
  return make('internal', `Google Drive failed: ${text}`);
}

/** The whole seconds of a `Retry-After` header, or `undefined`. */
function retryAfterSeconds(headers: Headers | Record<string, unknown> | undefined): number | undefined {
  const raw = headers instanceof Headers ? headers.get('retry-after') : headers?.['retry-after'];
  if (typeof raw !== 'string' || raw === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}
