// The contracts of a secret store adapter (milestone 7). SPECS.md, section "Adapter
// kit", part "2. Public interface", states them. The system store of `@zelkovajs/core`
// reads each secret with a secret store adapter. The core keeps the `env` store, and a
// package such as `@zelkovajs/secrets-1password` gives each other store.

import type { ErrorCode, ZelkovaError } from './errors.js';

/** The result of the read of one reference: the value, or the error of that reference alone. */
export type SecretReadResult = { value: string } | { error: ZelkovaError };

/**
 * A secret store adapter. It only reads. An administrator writes each value in the
 * store itself.
 */
export interface SecretStoreAdapter {
  /** The value of `ZELKOVA_SECRET_STORE`, for example `1password`. */
  readonly id: string;
  /** Throws `invalid_input` for a reference of a wrong form. It connects to nothing. */
  validate(ref: string): void;
  /**
   * Reads each reference in one call. One failed reference does not fail the others.
   * Throws for a failure of the whole call.
   */
  read(refs: readonly string[]): Promise<Map<string, SecretReadResult>>;
  /** A text that changes when a value can have changed. It holds no secret value. */
  revision(): Promise<string>;
  /** The result of the last call. It makes no call. */
  status(): { state: 'ok' | 'unavailable' | 'unknown'; code: ErrorCode | null; at: string | null };
}

/** What a secret store package exports as `secretStore`. */
export interface SecretStoreModule {
  /** The value of `ZELKOVA_SECRET_STORE`, for example `1password`. */
  readonly kind: string;
  /** Makes the store from the environment. The call connects to nothing. */
  create(settings: { env: Readonly<Record<string, string | undefined>> }): SecretStoreAdapter;
}
