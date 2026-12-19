import { monotonicFactory } from 'ulid';

import type { Clock } from '../../contracts/index.js';

/** The ID prefix of each Better Auth model that gets an ID from Zelkova's generator. */
export const AUTH_ID_PREFIXES: Readonly<Record<string, string>> = {
  session: 'ses',
  account: 'cred',
  verification: 'ver',
  jwks: 'jwk',
  oauthClient: 'ocl',
  oauthResource: 'ores',
  oauthClientResource: 'ocres',
  oauthAccessToken: 'oat',
  oauthRefreshToken: 'ort',
  oauthConsent: 'ocon',
  oauthClientAssertion: 'oasr',
};

/**
 * The `generateId` function for Better Auth. Each ID is a prefix and a ULID, as the
 * conventions of the core contracts state.
 *
 * A user row takes the ID of its account, and identity always passes that ID. So a
 * request for a new user ID is a bug, and the function throws.
 */
export function authIdGenerator(clock: Clock): (options: { model: string }) => string {
  const next = monotonicFactory();
  return ({ model }) => {
    if (model === 'user') {
      throw new Error('A Better Auth user takes the ID of its Zelkova account. Identity must pass that ID.');
    }
    const prefix = AUTH_ID_PREFIXES[model] ?? 'auth';
    return `${prefix}_${next(clock.now().getTime())}`;
  };
}
