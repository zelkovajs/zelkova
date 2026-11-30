import { ZelkovaError, positiveDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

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
    requestTimeoutMs: positiveDuration('server.requestTimeout', input.requestTimeout ?? SERVER_SETTING_DEFAULTS.requestTimeout),
    shutdownGraceMs: positiveDuration('server.shutdownGrace', input.shutdownGrace ?? SERVER_SETTING_DEFAULTS.shutdownGrace),
  };
}

/** One link of `console.links`: a link in the header of the console, after Runs. */
export interface ConsoleLink {
  /** The text of the link. */
  label: string;
  /** A path on the origin of the console, such as `/services/`, or an `https` URL. */
  href: string;
}

/** The settings of SPECS.md, section "Console", part "6. Configuration", that the web server reads. */
export interface ConsoleSettingsInput {
  /** `console.enabled`. If it is `false`, the web server serves no console. */
  enabled?: boolean;
  /**
   * `console.root`: the directory of the console files, relative to the project root.
   * Without it, the web server serves the built-in console. The application reads it.
   */
  root?: string;
  /** `console.links`. */
  links?: readonly ConsoleLink[];
}

/** The console settings after `resolveConsoleSettings` checked them. */
export interface ConsoleSettings {
  links: ConsoleLink[];
}

// `console.root` has no default: without it, the web server serves the built-in console.
export const CONSOLE_SETTING_DEFAULTS = { enabled: true, links: [] } as const satisfies Required<Omit<ConsoleSettingsInput, 'root'>>;

/**
 * Checks the console settings.
 * @throws {ZelkovaError} with the code `invalid_input` if a link has no label, or if its
 * `href` is not a same-origin path or an `https` URL. Startup then stops.
 */
export function resolveConsoleSettings(input: ConsoleSettingsInput = {}): ConsoleSettings {
  const links = input.links ?? CONSOLE_SETTING_DEFAULTS.links;
  if (!Array.isArray(links)) throw invalid('console.links', 'The setting console.links must be a list of links.');
  return {
    links: links.map((link: unknown, index) => {
      const at = `console.links.${index}`;
      const { label, href } = (typeof link === 'object' && link !== null ? link : {}) as Partial<ConsoleLink>;
      if (typeof label !== 'string' || label.trim() === '') {
        throw invalid(at, `The setting ${at}.label must be a text that is not empty.`);
      }
      if (typeof href !== 'string' || !isConsoleHref(href)) {
        throw invalid(at, `The setting ${at}.href must be a path that starts with one "/", or an https URL.`);
      }
      return { label, href };
    }),
  };
}

/**
 * True for a path on the origin of the console, or for an `https` URL. A browser
 * reads `//host/` as a different host, so a path must not start with `//`. A browser
 * also reads a backslash as a slash, and it removes a tab or a line break. So the
 * function refuses a backslash, each control character and each space.
 */
function isConsoleHref(href: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (href === '' || /[\s\u0000-\u001f\u007f\\]/.test(href)) return false;
  if (href.startsWith('/')) return !href.startsWith('//');
  try {
    const url = new URL(href);
    return url.protocol === 'https:' && url.hostname !== '';
  } catch {
    return false;
  }
}

function parseUrl(setting: string, value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw invalid(setting, `The setting ${setting} must hold absolute URLs.`);
  }
}

function invalid(setting: string, message: string): ZelkovaError {
  return new ZelkovaError('invalid_input', message, { setting });
}
