import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { ErrorCode } from '@zelkovajs/adapter-kit/contracts';

// `@zelkovajs/adapter-kit` owns `ZelkovaError`, so an adapter and the core share one class.
export { ZelkovaError };
export type { ErrorCode };

/**
 * When a step retries an error with this code.
 * - `always`: the step retries.
 * - `never`: the step does not retry.
 * - `step-timeout`: the step retries a step timeout only. A run timeout or a wait
 *   timeout fails the run, and nothing retries it.
 */
export type RetryRule = 'always' | 'never' | 'step-timeout';

export interface ErrorRule {
  retry: RetryRule;
  /** The HTTP status of the error. `null` if the error never reaches a client as an HTTP error. */
  httpStatus: number | null;
}

/** The retry rule and the HTTP status of each error code. The code alone decides both. */
export const ERROR_RULES: { readonly [C in ErrorCode]: Readonly<ErrorRule> } = {
  invalid_input: { retry: 'never', httpStatus: 400 },
  unauthenticated: { retry: 'never', httpStatus: 401 },
  permission_denied: { retry: 'never', httpStatus: 403 },
  not_found: { retry: 'never', httpStatus: 404 },
  conflict: { retry: 'never', httpStatus: 409 },
  budget_exceeded: { retry: 'never', httpStatus: 403 },
  model_not_allowed: { retry: 'never', httpStatus: 403 },
  approval_refused: { retry: 'never', httpStatus: null },
  source_unavailable: { retry: 'always', httpStatus: 503 },
  rate_limited: { retry: 'always', httpStatus: 429 },
  timeout: { retry: 'step-timeout', httpStatus: 504 },
  cancelled: { retry: 'never', httpStatus: null },
  non_retryable: { retry: 'never', httpStatus: 500 },
  unsupported_client: { retry: 'never', httpStatus: 400 },
  internal: { retry: 'never', httpStatus: 500 },
};

/** Each error code, in the order of the table in the spec. */
export const ERROR_CODES = Object.keys(ERROR_RULES) as readonly ErrorCode[];

/** Returns true if the value is a known error code. */
export function isErrorCode(value: string): value is ErrorCode {
  return Object.hasOwn(ERROR_RULES, value);
}

/**
 * Returns the error as a `ZelkovaError`. A different thrown value becomes an
 * `internal` error, and the original value is its cause.
 */
export function toZelkovaError(error: unknown): ZelkovaError {
  if (error instanceof ZelkovaError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ZelkovaError('internal', message, undefined, { cause: error });
}
