import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';

/**
 * Turns a reply status that is not 2xx into a contract error, with the rules of
 * SPECS.md, section "Shipped adapters", part "HTTP API".
 *
 * - `401` and `403` are `source_unavailable` with `details.reason = 'credential_rejected'`.
 * - `404` is `not_found`, and `409` is `conflict`.
 * - `429` is `rate_limited`, with `details.retryAfter` if the API sends `Retry-After`.
 * - `408` is `source_unavailable` with `details.reason = 'request_timeout'`. The step retries it.
 * - `5xx` is `source_unavailable`, with `details.retryAfter` if the API sends `Retry-After`.
 * - `400` and `422` are `invalid_input`.
 * - A redirect is `internal`. The adapter does not follow a redirect, because the base URL is fixed.
 * - Each other status is `internal`.
 *
 * The message and the details hold the operation name and the status only. They hold
 * no URL, no header and no body, so no token and no query value goes to a log.
 */
export function toHttpError(operation: string, status: number, headers: Headers): ZelkovaError {
  const make = (code: ZelkovaError['code'], message: string, extra: Record<string, unknown> = {}): ZelkovaError =>
    new ZelkovaError(code, message, { operation, status, ...extra });
  const where = `The HTTP operation "${operation}"`;
  const retryAfter = retryAfterSeconds(headers.get('retry-after'));
  const retry = retryAfter === undefined ? {} : { retryAfter: `${retryAfter}s` };

  if (status === 401 || status === 403) {
    return make('source_unavailable', `${where} failed with status ${status}: the API rejected the credential.`, { reason: 'credential_rejected' });
  }
  if (status === 404) return make('not_found', `${where} failed with status 404: the API did not find the record.`);
  if (status === 409) return make('conflict', `${where} failed with status 409: the API reported a conflict.`);
  if (status === 429) return make('rate_limited', `${where} failed with status 429: the API limited the rate of calls.`, retry);
  if (status === 408) return make('source_unavailable', `${where} failed with status 408: the API did not get the request in time.`, { reason: 'request_timeout' });
  if (status >= 500) return make('source_unavailable', `${where} failed with status ${status}.`, { reason: 'server_error', ...retry });
  if (status === 400 || status === 422) return make('invalid_input', `${where} failed with status ${status}: the API refused the request.`);
  if (status >= 300 && status < 400) {
    return make('internal', `${where} failed with status ${status}: the API sent a redirect, and the adapter does not follow one.`, {
      reason: 'redirect_refused',
    });
  }
  return make('internal', `${where} failed with status ${status}.`);
}

/** The whole seconds of a `Retry-After` header, or `undefined`. The header holds seconds or an HTTP date. */
export function retryAfterSeconds(raw: string | null, now: number = Date.now()): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds) : undefined;
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}
