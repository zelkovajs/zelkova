import { errors, importJWK, jwtVerify } from 'jose';
import type { JWK, JWTHeaderParameters, KeyObject } from 'jose';

import type { IdentityDeps } from '../deps.js';
import type { VerifiedAccessToken } from './port.js';

/** The clock leeway of SPECS.md for the expiry of an access token. */
export const ACCESS_TOKEN_LEEWAY_SECONDS = 60;

/** The algorithm of a key row without `alg`. It is the default of the `jwt` plugin. */
const DEFAULT_ALG = 'EdDSA';

type Key = { key: CryptoKey | KeyObject | Uint8Array; alg: string };

/**
 * The check of a JWT access token: the signature against a public key in `auth_jwks`,
 * the issuer `<publicUrl>/auth`, the audience, and the expiry with 60 seconds of
 * leeway. The time comes from the Clock of identity.
 *
 * The checker keeps each imported key in memory. A token with an unknown key ID reads
 * the table again, so a new key works at once. Zelkova does not rotate the keys in v0,
 * so no key leaves the table.
 */
export function createAccessTokenCheck(deps: Pick<IdentityDeps, 'store' | 'clock' | 'settings'>): {
  verify(token: string, audience: string): Promise<VerifiedAccessToken | null>;
} {
  const issuer = `${deps.settings.publicUrl}/auth`;
  let keys = new Map<string, Key>();

  const load = async (): Promise<void> => {
    const rows = await deps.store.db.selectFrom('auth_jwks').select(['id', 'public_key', 'alg']).execute();
    const next = new Map<string, Key>();
    for (const row of rows) {
      const alg = row.alg ?? DEFAULT_ALG;
      next.set(row.id, { key: await importJWK(JSON.parse(row.public_key) as JWK, alg), alg });
    }
    keys = next;
  };

  const keyOf = async (header: JWTHeaderParameters): Promise<Key | undefined> => {
    if (typeof header.kid !== 'string') return undefined;
    if (!keys.has(header.kid)) await load();
    return keys.get(header.kid);
  };

  return {
    async verify(token, audience) {
      // An opaque token, for example from a token request without `resource`, is not a JWT.
      if (token.split('.').length !== 3) return null;
      try {
        const { payload } = await jwtVerify(
          token,
          async (header) => {
            const found = await keyOf(header);
            // The header and the key row must name the same algorithm.
            if (found === undefined || header.alg !== found.alg) throw new errors.JWKSNoMatchingKey();
            return found.key;
          },
          {
            issuer,
            audience,
            clockTolerance: ACCESS_TOKEN_LEEWAY_SECONDS,
            currentDate: deps.clock.now(),
            requiredClaims: ['sub', 'azp', 'exp'],
          },
        );
        const { sub, azp } = payload as { sub?: unknown; azp?: unknown };
        if (typeof sub !== 'string' || typeof azp !== 'string') return null;
        return { subject: sub, clientId: azp };
      } catch (error) {
        if (error instanceof errors.JOSEError) return null;
        // A key row that does not parse, or a failed read of the store, is not a bad token.
        throw error;
      }
    },
  };
}
