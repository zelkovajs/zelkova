import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';

/** Node.js error codes that mean the server is not reachable. */
const UNREACHABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']);

/** SQLSTATE codes that mean the server refused the credential or the account. */
const CREDENTIAL_REJECTED = new Set(['28P01', '28000']);

/**
 * Turns an error of the `pg` driver into a contract error.
 *
 * - A rejected password is `source_unavailable` with `details.reason = 'credential_rejected'`.
 * - A connection failure is `source_unavailable`. A connection timeout or a statement timeout is `timeout`.
 * - A constraint violation (SQLSTATE class 23) is `conflict`.
 * - Each other error is `internal`.
 *
 * The message holds no input value and no credential. The original error is the cause.
 */
export function toPostgresError(error: unknown, operation: string | null): ZelkovaError {
  if (error instanceof ZelkovaError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  const where = operation === null ? 'The PostgreSQL database' : `The PostgreSQL operation "${operation}"`;
  const details = (extra: Record<string, unknown>): Record<string, unknown> =>
    operation === null ? extra : { operation, ...extra };
  const make = (errorCode: ZelkovaError['code'], text: string, extra: Record<string, unknown>): ZelkovaError =>
    new ZelkovaError(errorCode, text, details(extra), { cause: error });

  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    if (CREDENTIAL_REJECTED.has(code)) {
      return make('source_unavailable', 'The PostgreSQL database rejected the credential.', { reason: 'credential_rejected', sqlstate: code });
    }
    // Class 08 is a connection exception. 57P01 to 57P03 mean that the server shuts down
    // or cannot accept a connection now. Class 53 is insufficient resources, for example
    // too many connections.
    if (/^(08|53|57P0[1-3])/.test(code)) {
      return make('source_unavailable', `${where} is not reachable.`, { reason: 'unreachable', sqlstate: code });
    }
    if (code === '57014') {
      return make('timeout', `${where} stopped at the statement timeout.`, { sqlstate: code });
    }
    if (code.startsWith('23')) {
      return make('conflict', `${where} violated a constraint: ${message}`, { sqlstate: code });
    }
    return make('internal', `${where} failed: ${message}`, { sqlstate: code });
  }

  if (code === 'ETIMEDOUT' || /timeout exceeded when trying to connect|connection timeout/i.test(message)) {
    return make('timeout', `${where} did not connect in time.`, { reason: 'connect_timeout' });
  }
  if ((typeof code === 'string' && UNREACHABLE.has(code)) || /^Connection terminated/i.test(message)) {
    return make('source_unavailable', `${where} is not reachable.`, { reason: 'unreachable' });
  }
  return make('internal', `${where} failed: ${message}`, {});
}
