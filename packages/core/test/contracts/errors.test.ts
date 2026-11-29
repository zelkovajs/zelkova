import { describe, expect, it } from 'vitest';

import {
  ERROR_CODES,
  ERROR_RULES,
  isErrorCode,
  toZelkovaError,
  ZelkovaError,
  type ErrorCode,
  type ErrorRule,
} from '../../src/contracts/errors.js';

// The table in SPECS.md, section Core contracts, Errors.
const SPEC_TABLE: [ErrorCode, ErrorRule['retry'], ErrorRule['httpStatus']][] = [
  ['invalid_input', 'never', 400],
  ['unauthenticated', 'never', 401],
  ['permission_denied', 'never', 403],
  ['not_found', 'never', 404],
  ['conflict', 'never', 409],
  ['budget_exceeded', 'never', 403],
  ['model_not_allowed', 'never', 403],
  ['approval_refused', 'never', null],
  ['source_unavailable', 'always', 503],
  ['rate_limited', 'always', 429],
  ['timeout', 'step-timeout', 504],
  ['cancelled', 'never', null],
  ['non_retryable', 'never', 500],
  ['unsupported_client', 'never', 400],
  ['internal', 'never', 500],
];

describe('ERROR_RULES', () => {
  it('has one rule for each code and no other', () => {
    expect(ERROR_CODES).toEqual(SPEC_TABLE.map(([code]) => code));
  });

  it.each(SPEC_TABLE)('gives %s the retry rule %s and the HTTP status %s', (code, retry, httpStatus) => {
    expect(ERROR_RULES[code]).toEqual({ retry, httpStatus });
  });
});

describe('isErrorCode', () => {
  it('accepts each code', () => {
    for (const code of ERROR_CODES) expect(isErrorCode(code)).toBe(true);
  });

  it('rejects an unknown code and an inherited property', () => {
    expect(isErrorCode('teapot')).toBe(false);
    expect(isErrorCode('toString')).toBe(false);
  });
});

describe('ZelkovaError', () => {
  it('keeps the code, the message, the details and the cause', () => {
    const cause = new Error('socket closed');
    const error = new ZelkovaError('permission_denied', 'no access', { missing: ['crm:read'] }, { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ZelkovaError');
    expect(error.code).toBe('permission_denied');
    expect(error.message).toBe('no access');
    expect(error.details).toEqual({ missing: ['crm:read'] });
    expect(error.cause).toBe(cause);
  });
});

describe('toZelkovaError', () => {
  it('returns a ZelkovaError as it is', () => {
    const error = new ZelkovaError('conflict', 'lost the update');
    expect(toZelkovaError(error)).toBe(error);
  });

  it('wraps a different value as internal', () => {
    const thrown = new TypeError('x is undefined');
    const error = toZelkovaError(thrown);
    expect(error.code).toBe('internal');
    expect(error.cause).toBe(thrown);
    expect(toZelkovaError('text').code).toBe('internal');
  });
});
