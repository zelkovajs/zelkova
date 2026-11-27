import { ApiError } from './api.js';

/** The header that makes a repeated start of a run return the same run. SPECS.md, section "Entry points". */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** The number of times that the console sends a start again after no response arrived. */
export const START_RETRIES = 2;

/**
 * Makes a new idempotency key: 32 hexadecimal characters from 16 random bytes. The key
 * uses `crypto.getRandomValues`, because `crypto.randomUUID` needs a secure context.
 */
export function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Holds one key for each submission of a form. The same input gets the same key until a
 * start succeeds. Changed input, or a submission after a success, gets a new key.
 */
export class SubmissionKeys {
  private last: { input: string; key: string } | undefined;

  constructor(private readonly create: () => string = newIdempotencyKey) {}

  /** The key for a submission of the input. */
  keyFor(input: unknown): string {
    const text = JSON.stringify(input) ?? '';
    if (this.last?.input !== text) this.last = { input: text, key: this.create() };
    return this.last.key;
  }

  /** Forgets the key after a start succeeded. The next submission then gets a new key. */
  succeeded(): void {
    this.last = undefined;
  }
}

/**
 * Returns true if the console sends the start again with the same key. Only an error
 * without a response causes a retry: the server possibly started the run, and the key
 * then returns that run.
 */
export function retryStart(failures: number, error: unknown): boolean {
  return error instanceof ApiError && error.status === 0 && failures < START_RETRIES;
}
