// The error that an adapter throws. `@zelkovajs/core` imports this class, so the core
// sees each such error as a `ZelkovaError` too.

export type ErrorCode =
  | 'invalid_input' | 'unauthenticated' | 'permission_denied' | 'not_found' | 'conflict'
  | 'budget_exceeded' | 'model_not_allowed' | 'approval_refused'
  | 'source_unavailable' | 'rate_limited' | 'timeout'
  | 'cancelled' | 'non_retryable' | 'unsupported_client' | 'internal';

export class ZelkovaError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,                       // may hold organization data: stored encrypted
    readonly details?: Record<string, unknown>, // safe metadata only, e.g. { missing: ['crm:read'] }
    options?: { cause?: unknown },
  ) { super(message, options); }
}

ZelkovaError.prototype.name = 'ZelkovaError';
