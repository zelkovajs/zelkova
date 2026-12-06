import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { mcp } from '@better-auth/mcp';
import { getCurrentAdapter } from 'better-auth';
import type { BetterAuthPlugin } from 'better-auth';
import { jwt } from 'better-auth/plugins';
import type { Jwk } from 'better-auth/plugins';

import type { IdentitySettings } from '../settings.js';
import type { ClientMetadataFetch } from './port.js';

/** The two OAuth scopes. Zelkova's own permissions are never OAuth scopes. */
export const OAUTH_SCOPES = ['zelkova', 'offline_access'] as const;

/** The resource URL of the MCP server: `<publicUrl>/mcp`. */
export function mcpResource(publicUrl: string): string {
  return `${publicUrl}/mcp`;
}

/** The resource URL of the HTTP API: `<publicUrl>/v1`. */
export function apiResource(publicUrl: string): string {
  return `${publicUrl}/v1`;
}

/**
 * The tables of the OAuth plugins, with the fields of each model. Each field gets
 * its snake_case name as its column. `202612030250_identity_oauth-tables` holds the
 * schema that the generator of Better Auth produces for this mapping.
 */
export const OAUTH_TABLES = {
  jwks: { table: 'auth_jwks', fields: ['publicKey', 'privateKey', 'createdAt', 'expiresAt', 'alg', 'crv'] },
  oauthClient: {
    table: 'auth_oauth_clients',
    fields: [
      'clientId', 'clientSecret', 'clientDiscoveryId', 'disabled', 'skipConsent', 'enableEndSession', 'subjectType',
      'scopes', 'clientCredentialsScopes', 'userId', 'createdAt', 'updatedAt', 'name', 'uri', 'icon', 'contacts', 'tos',
      'policy', 'softwareId', 'softwareVersion', 'softwareStatement', 'redirectUris', 'postLogoutRedirectUris',
      'backchannelLogoutUri', 'backchannelLogoutSessionRequired', 'tokenEndpointAuthMethod', 'applicationType', 'jwks',
      'jwksUri', 'grantTypes', 'responseTypes', 'requirePKCE', 'dpopBoundAccessTokens', 'referenceId', 'metadata',
    ],
  },
  oauthResource: {
    table: 'auth_oauth_resources',
    fields: [
      'identifier', 'name', 'accessTokenTtl', 'refreshTokenTtl', 'signingAlgorithm', 'signingKeyId', 'allowedScopes',
      'customClaims', 'dpopBoundAccessTokensRequired', 'disabled', 'createdAt', 'updatedAt', 'policyVersion', 'metadata',
    ],
  },
  oauthClientResource: { table: 'auth_oauth_client_resources', fields: ['clientId', 'resourceId', 'metadata', 'createdAt'] },
  oauthRefreshToken: {
    table: 'auth_oauth_refresh_tokens',
    fields: [
      'token', 'clientId', 'sessionId', 'userId', 'referenceId', 'authorizationCodeId', 'resources', 'requestedUserInfoClaims',
      'expiresAt', 'createdAt', 'revoked', 'rotatedAt', 'rotationReplayResponse', 'rotationReplayExpiresAt', 'authTime',
      'confirmation', 'scopes',
    ],
  },
  oauthAccessToken: {
    table: 'auth_oauth_access_tokens',
    fields: [
      'token', 'clientId', 'sessionId', 'userId', 'referenceId', 'authorizationCodeId', 'resources', 'requestedUserInfoClaims',
      'refreshId', 'expiresAt', 'createdAt', 'revoked', 'confirmation', 'scopes',
    ],
  },
  oauthConsent: {
    table: 'auth_oauth_consents',
    fields: ['clientId', 'userId', 'referenceId', 'resources', 'requestedUserInfoClaims', 'scopes', 'createdAt', 'updatedAt'],
  },
  oauthClientAssertion: { table: 'auth_oauth_client_assertions', fields: ['expiresAt'] },
} as const;

/** `requirePKCE` becomes `require_pkce`, and `authTime` becomes `auth_time`. */
export function snakeCase(name: string): string {
  return name.replace(/[A-Z]+/g, (upper, at: number) => `${at === 0 ? '' : '_'}${upper.toLowerCase()}`);
}

type Model = keyof typeof OAUTH_TABLES;

function schemaOf<M extends Model>(model: M): { modelName: string; fields: Record<string, string> } {
  const { table, fields } = OAUTH_TABLES[model];
  return { modelName: table, fields: Object.fromEntries(fields.map((field) => [field, snakeCase(field)])) };
}

/**
 * The paths of the OAuth plugins that identity never serves. The handler of the
 * engine already refuses each path outside its list. These paths are also off in
 * Better Auth itself, so no call can reach them. A signed-in person could otherwise
 * create or change an OAuth client at the client management endpoints.
 */
export const OAUTH_DISABLED_PATHS: readonly string[] = [
  // The session JWT of the `jwt` plugin. Only OAuth access tokens are JWTs.
  '/token',
  '/oauth2/register',
  '/oauth2/create-client',
  '/oauth2/get-client',
  '/oauth2/get-clients',
  '/oauth2/update-client',
  '/oauth2/delete-client',
  '/oauth2/client/rotate-secret',
  '/oauth2/client/rotate-keys',
  '/oauth2/get-consent',
  '/oauth2/get-consents',
  '/oauth2/update-consent',
  '/oauth2/delete-consent',
  '/oauth2/continue',
  '/oauth2/public-client-prelogin',
  '/oauth2/introspect',
  '/oauth2/userinfo',
  '/oauth2/end-session',
  '/oauth2/end-session/confirm',
];

export interface OAuthPluginOptions {
  settings: IdentitySettings;
  /** The fetch transport of the Client ID Metadata Documents. The default accepts only a public HTTPS client ID. */
  clientMetadataFetch?: ClientMetadataFetch | undefined;
  /** Runs after the `jwt` plugin writes a new key to `auth_jwks`. */
  onKeyCreated?: (() => void) | undefined;
  /**
   * Resolves true if the account may create an OAuth client. Without it, each client
   * action fails.
   */
  clientPrivileges?: ((accountId: string) => Promise<boolean>) | undefined;
}

/**
 * The plugins of the OAuth 2.1 authorization server of the MCP authorization profile:
 *
 * - `jwt()` signs the access tokens with the keys in `auth_jwks`. Better Auth encrypts
 *   each private key with the auth secret. After it writes a new key, the plugin calls
 *   `onKeyCreated`.
 * - `mcp()` is the OAuth server. It binds each access token to `<publicUrl>/mcp` or
 *   `<publicUrl>/v1` with the resource indicator.
 * - `cimd()` makes a client from its Client ID Metadata Document. Dynamic client
 *   registration stays off.
 */
export function oauthPlugins(options: OAuthPluginOptions): BetterAuthPlugin[] {
  const { settings } = options;
  const mcpUrl = mcpResource(settings.publicUrl);
  const apiUrl = apiResource(settings.publicUrl);
  return [
    jwt({
      disableSettingJwtHeader: true,
      schema: { jwks: schemaOf('jwks') },
      adapter: {
        // The default write of the plugin, and then the notice. The adapter of a
        // transaction comes first, as in the default.
        async createJwk(data, ctx) {
          const adapter = await getCurrentAdapter(ctx.context.adapter);
          const key = await adapter.create<Omit<Jwk, 'id'>, Jwk>({
            model: 'jwks',
            data: { ...data, createdAt: new Date() },
          });
          options.onKeyCreated?.();
          return key;
        },
      },
    }),
    mcp({
      loginPage: '/sign-in',
      consentPage: '/consent',
      resource: mcpUrl,
      resources: [apiUrl],
      // A client from a metadata document gets only the MCP resource by default.
      // This links the API resource as well.
      clientRegistrationDefaultResources: [mcpUrl, apiUrl],
      scopes: [...OAUTH_SCOPES],
      // `client_credentials` is the grant of the clients of service accounts.
      grantTypes: ['authorization_code', 'refresh_token', 'client_credentials'],
      // Better Auth asks this hook for each client action. Identity creates a client
      // only for a service account, as an administrator with `zelkova:accounts`.
      clientPrivileges: async ({ user }) => user !== undefined && (await options.clientPrivileges?.(user.id)) === true,
      accessTokenExpiresIn: Math.floor(settings.oauthAccessTokenTtlMs / 1_000),
      refreshTokenExpiresIn: Math.floor(settings.oauthRefreshTokenTtlMs / 1_000),
      // A refresh token works once. A second use fails, also within a short time.
      refreshTokenReuseInterval: 0,
      schema: {
        oauthClient: schemaOf('oauthClient'),
        oauthResource: schemaOf('oauthResource'),
        oauthClientResource: schemaOf('oauthClientResource'),
        oauthRefreshToken: schemaOf('oauthRefreshToken'),
        oauthAccessToken: schemaOf('oauthAccessToken'),
        oauthConsent: schemaOf('oauthConsent'),
        oauthClientAssertion: schemaOf('oauthClientAssertion'),
      },
    }),
    cimd({
      fetchClientMetadataResource: options.clientMetadataFetch ?? fetchClientMetadataResource,
      metadataProfile: 'mcp-2026-07-28',
    }),
  ] as BetterAuthPlugin[];
}
