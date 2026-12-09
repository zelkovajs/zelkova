import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import { errors } from 'playwright-core';

// The errors of the browser adapter. SPECS.md, section "Browser connections", part 4,
// states the map. No message and no detail holds the text of a Playwright error,
// because that text can quote the page, for example a locator that found an element.

/** The text of a Playwright error after the page, the context or the browser closed. */
const CLOSED = /has been closed|Target closed|Browser closed|browser has disconnected/i;

/** The session of the connection is not valid: the session check returned false. */
export function credentialRejected(connection: string, sessionVersion: number): ZelkovaError {
  return new ZelkovaError('source_unavailable', `The session of the browser connection "${connection}" is not valid. A person must log in again.`, {
    reason: 'credential_rejected',
    connection,
    sessionVersion,
  });
}

/** The worker or the site cannot be reached. A step retries this error. */
export function connectionFailed(connection: string, what: string): ZelkovaError {
  return new ZelkovaError('source_unavailable', `The browser connection "${connection}" ${what}.`, { reason: 'connection_failed', connection });
}

/** The error of an aborted signal: the reason of the signal if it is a ZelkovaError, otherwise `cancelled`. */
export function abortError(signal: AbortSignal, connection: string): ZelkovaError {
  const reason: unknown = signal.reason;
  if (reason instanceof ZelkovaError) return reason;
  return new ZelkovaError('cancelled', `The browser operation of the connection "${connection}" stopped because its signal aborted.`, { connection });
}

/**
 * Maps an error of a script or of the session check.
 *
 * - A `ZelkovaError` stays as it is.
 * - A Playwright `TimeoutError` is `timeout`.
 * - A network error of the page (`net::ERR_...`) is `source_unavailable` with `connection_failed`.
 * - A closed page, context or browser is `source_unavailable` with `connection_failed`.
 * - Each other error is `internal`.
 */
export function scriptError(error: unknown, connection: string, connected: boolean): ZelkovaError {
  if (error instanceof ZelkovaError) return error;
  if (error instanceof errors.TimeoutError) {
    return new ZelkovaError('timeout', `A browser operation of the connection "${connection}" waited too long for the page.`, { connection });
  }
  const message = error instanceof Error ? error.message : '';
  if (/net::ERR_[A-Z_]+/.test(message)) return connectionFailed(connection, 'cannot reach the site');
  if (!connected || CLOSED.test(message)) return connectionFailed(connection, 'lost its browser');
  const name = error instanceof Error ? error.name : typeof error;
  return new ZelkovaError('internal', `A browser operation of the connection "${connection}" failed with ${name}.`, { connection });
}
