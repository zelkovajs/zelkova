import { ZelkovaError, parseDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts';

/**
 * The settings of SPECS.md, section "Entry points", part "6. Configuration", that the
 * web server reads. The `mcp.*` settings belong to the MCP server (milestone 3).
 */
export interface ServerSettingsInput {
  /** `server.publicUrl`. It must be `https`, except for `localhost`. */
  publicUrl: string;
  /** `server.port`. */
  port?: number;
  /** `server.allowedOrigins`: more origins that may use cookie sessions. */
  allowedOrigins?: readonly string[];
  /** `server.trustProxy`: `true`, or the addresses of the proxies, for client IPs. */
  trustProxy?: boolean | readonly string[];
  /** `server.maxBodyBytes`. */
  maxBodyBytes?: number;
  /** `server.requestTimeout`. */
  requestTimeout?: Duration;
  /** `server.shutdownGrace`. */
  shutdownGrace?: Duration;
}

/** The settings after `resolveServerSettings` parsed them. */
export interface ServerSettings {
  /** The public URL without a trailing slash. */
  publicUrl: string;
  port: number;
  /** The origin of `publicUrl` and each allowed origin, in the form `scheme://host[:port]`. */
  origins: ReadonlySet<string>;
  trustProxy: boolean | string[];
  maxBodyBytes: number;
  requestTimeoutMs: number;
  shutdownGraceMs: number;
}

export const SERVER_SETTING_DEFAULTS = {
  port: 8080,
  allowedOrigins: [],
  trustProxy: false,
  maxBodyBytes: 2 * 1024 * 1024,
  requestTimeout: '60s',
  shutdownGrace: '30s',
} as const satisfies Omit<Required<ServerSettingsInput>, 'publicUrl'>;

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Applies the defaults and parses the values.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveServerSettings(input: ServerSettingsInput): ServerSettings {
  const publicUrl = parseUrl('server.publicUrl', input.publicUrl);
  if (publicUrl.protocol !== 'https:' && !(publicUrl.protocol === 'http:' && LOCAL_HOSTS.has(publicUrl.hostname))) {
    throw invalid('server.publicUrl', 'The setting server.publicUrl must be an https URL, except for localhost.');
  }
  const origins = new Set([publicUrl.origin]);
  for (const origin of input.allowedOrigins ?? SERVER_SETTING_DEFAULTS.allowedOrigins) {
    const url = parseUrl('server.allowedOrigins', origin);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw invalid('server.allowedOrigins', 'Each origin in server.allowedOrigins must be an http or https URL.');
    }
    origins.add(url.origin);
  }

  const port = input.port ?? SERVER_SETTING_DEFAULTS.port;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw invalid('server.port', 'The setting server.port must be a whole number from 0 to 65535.');
  }
  const maxBodyBytes = input.maxBodyBytes ?? SERVER_SETTING_DEFAULTS.maxBodyBytes;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw invalid('server.maxBodyBytes', 'The setting server.maxBodyBytes must be a whole number of 1 or more.');
  }
  const trustProxy = input.trustProxy ?? SERVER_SETTING_DEFAULTS.trustProxy;
  if (typeof trustProxy !== 'boolean' && !(Array.isArray(trustProxy) && trustProxy.every((a) => typeof a === 'string'))) {
    throw invalid('server.trustProxy', 'The setting server.trustProxy must be a boolean or a list of addresses.');
  }

  return {
    publicUrl: publicUrl.toString().replace(/\/+$/, ''),
    port,
    origins,
    trustProxy: typeof trustProxy === 'boolean' ? trustProxy : [...trustProxy],
    maxBodyBytes,
    requestTimeoutMs: duration('server.requestTimeout', input.requestTimeout ?? SERVER_SETTING_DEFAULTS.requestTimeout),
    shutdownGraceMs: duration('server.shutdownGrace', input.shutdownGrace ?? SERVER_SETTING_DEFAULTS.shutdownGrace),
  };
}

function parseUrl(setting: string, value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw invalid(setting, `The setting ${setting} must hold absolute URLs.`);
  }
}

function duration(setting: string, value: string): number {
  let ms: number;
  try {
    ms = parseDuration(value);
  } catch (error) {
    throw invalid(setting, `The setting ${setting} is not valid: ${(error as Error).message}`);
  }
  if (ms < 1) throw invalid(setting, `The setting ${setting} must be longer than 0ms.`);
  return ms;
}

function invalid(setting: string, message: string): ZelkovaError {
  return new ZelkovaError('invalid_input', message, { setting });
}
