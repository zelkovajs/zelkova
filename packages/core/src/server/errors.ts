import { ERROR_RULES, ZelkovaError, toZelkovaError } from '../contracts/index.js';
import type { ErrorCode, RequestId } from '../contracts/index.js';

/** The API error body of SPECS.md, section "Core contracts", part "Errors". */
export interface ErrorBody {
  error: {
    code: ErrorCode;
    message?: string;
    details?: Record<string, unknown>;
    requestId: RequestId;
    runId?: string;
  };
}

/** The message that an `internal` error shows to the caller. The real message goes to the log. */
export const INTERNAL_MESSAGE = 'An internal error occurred. Give the request ID to support.';

/** An error that Fastify raised, for example for a body that is too large or not JSON. */
interface FastifyLikeError {
  code?: unknown;
  statusCode?: unknown;
  validation?: unknown;
}

/**
 * Turns a thrown value into a `ZelkovaError` and its HTTP status. An error from Fastify
 * about the request becomes `invalid_input`. A body over `server.maxBodyBytes` keeps
 * the status 413.
 */
export function classify(error: unknown): { error: ZelkovaError; status: number } {
  if (error instanceof ZelkovaError) return { error, status: statusOf(error.code) };
  const fastify = (typeof error === 'object' && error !== null ? error : {}) as FastifyLikeError;
  const code = typeof fastify.code === 'string' ? fastify.code : '';
  const statusCode = typeof fastify.statusCode === 'number' ? fastify.statusCode : 500;
  if (code === 'FST_ERR_CTP_BODY_TOO_LARGE' || statusCode === 413) {
    return { error: new ZelkovaError('invalid_input', 'The request body is too large.', { reason: 'too_large' }), status: 413 };
  }
  if (code.startsWith('FST_ERR_CTP_') || code === 'FST_ERR_VALIDATION' || (statusCode >= 400 && statusCode < 500)) {
    return {
      error: new ZelkovaError('invalid_input', 'The request is not valid JSON of the expected form.', { reason: 'malformed' }),
      status: 400,
    };
  }
  const wrapped = toZelkovaError(error);
  return { error: wrapped, status: statusOf(wrapped.code) };
}

/** The HTTP status of an error code. A code without a status in the contracts becomes 500. */
export function statusOf(code: ErrorCode): number {
  return ERROR_RULES[code].httpStatus ?? 500;
}

/**
 * Makes the error body. An error that names a run has `details.runId`. The server
 * cannot know if the caller may read that run, so the body omits the message of such
 * an error. An `internal` error always gets the generic message.
 */
export function errorBody(error: ZelkovaError, requestId: RequestId): ErrorBody {
  const { runId, ...rest } = error.details ?? {};
  const body: ErrorBody['error'] = { code: error.code, requestId };
  if (error.code === 'internal') body.message = INTERNAL_MESSAGE;
  else if (runId === undefined) body.message = error.message;
  if (error.code !== 'internal' && Object.keys(rest).length > 0) body.details = rest;
  if (typeof runId === 'string') body.runId = runId;
  return { error: body };
}

/** The seconds for the `Retry-After` header of a `rate_limited` error, from `details.retryAfter`. */
export function retryAfterSeconds(error: ZelkovaError): number | undefined {
  const value = error.details?.['retryAfter'];
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(1, Math.ceil(value));
  if (typeof value === 'string') {
    const match = /^(\d+)s$/.exec(value);
    if (match?.[1] !== undefined) return Math.max(1, Number(match[1]));
  }
  return undefined;
}
