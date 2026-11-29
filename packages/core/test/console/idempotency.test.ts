import { describe, expect, it } from 'vitest';

import { ApiError } from '../../console/src/app/api.js';
import { START_RETRIES, SubmissionKeys, newIdempotencyKey, retryStart } from '../../console/src/app/idempotency.js';

describe('idempotency keys of the workflow form', () => {
  it('a new key holds 32 hexadecimal characters, and two keys are different', () => {
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(newIdempotencyKey()).not.toBe(key);
  });

  it('the same input gets the same key until a start succeeds', () => {
    let count = 0;
    const keys = new SubmissionKeys(() => `k${++count}`);
    expect(keys.keyFor({ workflow: 'a', input: { month: '2026-10' } })).toBe('k1');
    expect(keys.keyFor({ workflow: 'a', input: { month: '2026-10' } })).toBe('k1');
    // Changed input is a new submission.
    expect(keys.keyFor({ workflow: 'a', input: { month: '2026-11' } })).toBe('k2');
    expect(keys.keyFor({ workflow: 'b', input: { month: '2026-11' } })).toBe('k3');
    // After a success, the same input is a new submission.
    keys.succeeded();
    expect(keys.keyFor({ workflow: 'b', input: { month: '2026-11' } })).toBe('k4');
  });

  it('only an error without a response sends the start again, and only a limited number of times', () => {
    const network = new ApiError(0, undefined, 'No response arrived.', undefined, undefined, '/v1/workflows/a/runs');
    const conflict = new ApiError(409, 'conflict', 'Conflict.', undefined, 'req_1', '/v1/workflows/a/runs');
    const server = new ApiError(500, 'internal', 'Internal.', undefined, 'req_2', '/v1/workflows/a/runs');
    expect(retryStart(0, network)).toBe(true);
    expect(retryStart(START_RETRIES, network)).toBe(false);
    expect(retryStart(0, conflict)).toBe(false);
    expect(retryStart(0, server)).toBe(false);
    expect(retryStart(0, new Error('other'))).toBe(false);
  });
});
