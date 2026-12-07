import { describe, expect, it } from 'vitest';

import { resolveIdentitySettings } from '../../src/identity/index.js';

describe('resolveIdentitySettings', () => {
  it('applies the defaults of SPECS.md', () => {
    expect(resolveIdentitySettings({ publicUrl: 'https://zelkova.example.com/' })).toEqual({
      publicUrl: 'https://zelkova.example.com',
      sessionLifetimeMs: 7 * 86_400_000,
      sessionExtendAfterMs: 86_400_000,
      passwordMinLength: 12,
      signInMaxFailures: 10,
      invitationTtlMs: 7 * 86_400_000,
      linkChallengeTtlMs: 900_000,
      oauthAccessTokenTtlMs: 3_600_000,
      oauthRefreshTokenTtlMs: 30 * 86_400_000,
      linkProviders: [],
      requireMfaForAdmins: true,
    });
  });

  it('refuses a bad value and names the setting', () => {
    const cases = [
      [{ publicUrl: 'not a url' }, 'server.publicUrl'],
      [{ publicUrl: 'ftp://zelkova.example.com' }, 'server.publicUrl'],
      [{ publicUrl: 'https://z.test', session: { lifetime: '7x' } }, 'identity.session.lifetime'],
      [{ publicUrl: 'https://z.test', session: { lifetime: '1d', extendAfter: '1d' } }, 'identity.session.extendAfter'],
      [{ publicUrl: 'https://z.test', password: { minLength: 0 } }, 'identity.password.minLength'],
      [{ publicUrl: 'https://z.test', signIn: { maxFailures: 1.5 } }, 'identity.signIn.maxFailures'],
      [{ publicUrl: 'https://z.test', invitationTtl: '7x' }, 'identity.invitationTtl'],
      [{ publicUrl: 'https://z.test', invitationTtl: '500ms' }, 'identity.invitationTtl'],
      [{ publicUrl: 'https://z.test', linkChallengeTtl: '15x' }, 'identity.linkChallengeTtl'],
      [{ publicUrl: 'https://z.test', oauth: { accessTokenTtl: '1x' } }, 'identity.oauth.accessTokenTtl'],
      [{ publicUrl: 'https://z.test', oauth: { refreshTokenTtl: '500ms' } }, 'identity.oauth.refreshTokenTtl'],
    ] as const;
    for (const [input, setting] of cases) {
      expect(() => resolveIdentitySettings(input as never), setting).toThrow(expect.objectContaining({ code: 'invalid_input', details: { setting } }));
    }
  });
});
