import { ZelkovaError, isSecretName, parseDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/** The identity settings that the code reads. The sign-in providers arrive in a later milestone. */
export interface IdentitySettingsInput {
  /** `server.publicUrl`, shared with the entry points. */
  publicUrl: string;
  session?: { lifetime?: Duration; extendAfter?: Duration };
  password?: { minLength?: number };
  signIn?: { maxFailures?: number };
  /** `identity.invitationTtl`: how long an invitation from `invite` or `reissueInvite` stays valid. */
  invitationTtl?: Duration;
  /** `identity.linkChallengeTtl`: how long a link URL of `startFromChannel` stays valid. */
  linkChallengeTtl?: Duration;
  /** The lifetimes of the tokens that the OAuth authorization server issues. */
  oauth?: { accessTokenTtl?: Duration; refreshTokenTtl?: Duration };
  /** `identity.linkProviders`: the chat services that a person can link from My account. */
  linkProviders?: readonly LinkProviderInput[];
  /** `identity.requireMfaForAdmins`: an owner or an administrator needs a passkey or TOTP for a session. */
  requireMfaForAdmins?: boolean;
}

/** The chat services of `identity.linkProviders`. `oidc` is a generic OpenID Connect provider. */
export type LinkProviderName = 'slack' | 'discord' | 'oidc';

/** One entry of `identity.linkProviders`. */
export interface LinkProviderInput {
  provider: LinkProviderName;
  /**
   * The OpenID Connect issuer. The default for Slack is `https://slack.com`. `oidc` has
   * no default. Discord is not an OpenID Connect provider: its `issuer` is the base URL
   * of its sign-in page and its API, `https://discord.com` by default.
   */
  issuer?: string;
  clientId: string;
  /** The name of a stored secret of kind `adapter` that holds the client secret, never the value itself. */
  clientSecret: string;
}

/** One entry of `identity.linkProviders` after `resolveIdentitySettings` checked it. */
export interface LinkProviderSetting {
  provider: LinkProviderName;
  /** The issuer without a trailing slash. */
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** The default issuer of each chat service. `oidc` has no default, so its entry needs an issuer. */
export const LINK_PROVIDER_ISSUERS: { readonly [P in LinkProviderName]: string | null } = {
  slack: 'https://slack.com',
  discord: 'https://discord.com',
  oidc: null,
};

/** The identity settings after `resolveIdentitySettings` parsed them. */
export interface IdentitySettings {
  /** The public URL without a trailing slash, for example `https://zelkova.example.com`. */
  publicUrl: string;
  sessionLifetimeMs: number;
  sessionExtendAfterMs: number;
  passwordMinLength: number;
  signInMaxFailures: number;
  invitationTtlMs: number;
  linkChallengeTtlMs: number;
  /** `identity.oauth.accessTokenTtl`: the lifetime of an OAuth access token. */
  oauthAccessTokenTtlMs: number;
  /** `identity.oauth.refreshTokenTtl`: the lifetime of an OAuth refresh token. */
  oauthRefreshTokenTtlMs: number;
  /** `identity.linkProviders`, in the order of the setting. */
  linkProviders: LinkProviderSetting[];
  /** `identity.requireMfaForAdmins`. */
  requireMfaForAdmins: boolean;
}

export const IDENTITY_SETTING_DEFAULTS = {
  session: { lifetime: '7d', extendAfter: '1d' },
  password: { minLength: 12 },
  signIn: { maxFailures: 10 },
  invitationTtl: '7d',
  linkChallengeTtl: '15m',
  oauth: { accessTokenTtl: '1h', refreshTokenTtl: '30d' },
  requireMfaForAdmins: true,
} as const;

/** Better Auth refuses a password longer than this. */
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveIdentitySettings(input: IdentitySettingsInput): IdentitySettings {
  const lifetime = duration('identity.session.lifetime', input.session?.lifetime ?? IDENTITY_SETTING_DEFAULTS.session.lifetime);
  const extendAfter = duration(
    'identity.session.extendAfter',
    input.session?.extendAfter ?? IDENTITY_SETTING_DEFAULTS.session.extendAfter,
  );
  if (extendAfter >= lifetime) {
    throw new ZelkovaError(
      'invalid_input',
      'The setting identity.session.extendAfter must be shorter than identity.session.lifetime.',
      { setting: 'identity.session.extendAfter' },
    );
  }
  const minLength = input.password?.minLength ?? IDENTITY_SETTING_DEFAULTS.password.minLength;
  if (!Number.isSafeInteger(minLength) || minLength < 1 || minLength > PASSWORD_MAX_LENGTH) {
    throw new ZelkovaError(
      'invalid_input',
      `The setting identity.password.minLength must be a whole number from 1 to ${PASSWORD_MAX_LENGTH}.`,
      { setting: 'identity.password.minLength' },
    );
  }
  const maxFailures = input.signIn?.maxFailures ?? IDENTITY_SETTING_DEFAULTS.signIn.maxFailures;
  if (!Number.isSafeInteger(maxFailures) || maxFailures < 1) {
    throw new ZelkovaError('invalid_input', 'The setting identity.signIn.maxFailures must be a whole number of 1 or more.', {
      setting: 'identity.signIn.maxFailures',
    });
  }
  return {
    publicUrl: publicUrl(input.publicUrl),
    sessionLifetimeMs: lifetime,
    sessionExtendAfterMs: extendAfter,
    passwordMinLength: minLength,
    signInMaxFailures: maxFailures,
    invitationTtlMs: duration('identity.invitationTtl', input.invitationTtl ?? IDENTITY_SETTING_DEFAULTS.invitationTtl),
    linkChallengeTtlMs: duration(
      'identity.linkChallengeTtl',
      input.linkChallengeTtl ?? IDENTITY_SETTING_DEFAULTS.linkChallengeTtl,
    ),
    oauthAccessTokenTtlMs: duration(
      'identity.oauth.accessTokenTtl',
      input.oauth?.accessTokenTtl ?? IDENTITY_SETTING_DEFAULTS.oauth.accessTokenTtl,
    ),
    oauthRefreshTokenTtlMs: duration(
      'identity.oauth.refreshTokenTtl',
      input.oauth?.refreshTokenTtl ?? IDENTITY_SETTING_DEFAULTS.oauth.refreshTokenTtl,
    ),
    linkProviders: linkProviders(input.linkProviders ?? []),
    requireMfaForAdmins: input.requireMfaForAdmins ?? IDENTITY_SETTING_DEFAULTS.requireMfaForAdmins,
  };
}

/** Checks `identity.linkProviders`: one entry for each chat service, an issuer URL and a secret name. */
function linkProviders(input: readonly LinkProviderInput[]): LinkProviderSetting[] {
  const setting = 'identity.linkProviders';
  const fail = (message: string): never => {
    throw new ZelkovaError('invalid_input', `The setting ${setting} is not valid: ${message}`, { setting });
  };
  const seen = new Set<string>();
  return input.map((entry) => {
    if (!Object.hasOwn(LINK_PROVIDER_ISSUERS, entry.provider)) fail(`the provider "${String(entry.provider)}" is not known.`);
    if (seen.has(entry.provider)) fail(`the provider "${entry.provider}" occurs more than one time.`);
    seen.add(entry.provider);
    if (typeof entry.clientId !== 'string' || entry.clientId === '') fail('each entry needs a clientId.');
    if (typeof entry.clientSecret !== 'string' || !isSecretName(entry.clientSecret)) {
      fail('each clientSecret must be the name of a stored secret, such as identity.link.slack.');
    }
    const value = entry.issuer ?? LINK_PROVIDER_ISSUERS[entry.provider];
    if (value === null) return fail(`the provider "${entry.provider}" needs an issuer.`);
    return { provider: entry.provider, issuer: issuer(value, fail), clientId: entry.clientId, clientSecret: entry.clientSecret };
  });
}

/** An `https` issuer, or an `http` issuer on the loopback host for a test. */
function issuer(value: string, fail: (message: string) => never): string {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // The check below refuses the value.
  }
  const loopback = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
  if (url === null || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) || url.search !== '' || url.hash !== '') {
    fail('each issuer must be an https URL without a query.');
  }
  return value.replace(/\/+$/, '');
}

function publicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ZelkovaError('invalid_input', 'The setting server.publicUrl must be an absolute URL.', { setting: 'server.publicUrl' });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ZelkovaError('invalid_input', 'The setting server.publicUrl must be an http or https URL.', {
      setting: 'server.publicUrl',
    });
  }
  return url.toString().replace(/\/+$/, '');
}

function duration(setting: string, value: string): number {
  let ms: number;
  try {
    ms = parseDuration(value);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} is not valid: ${(error as Error).message}`, { setting });
  }
  if (ms < 1_000) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be 1 second or more.`, { setting });
  }
  return ms;
}
