import { ZelkovaError, positiveDuration } from '../contracts/index.js';
import type { ConsoleLink, Duration } from '../contracts/index.js';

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

/** The host names of this computer, as `URL.hostname` gives them. */
export const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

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

// The core contracts own `ConsoleLink`, because `GET /v1/me` returns it. The web server exports it again.
export type { ConsoleLink };

/** The settings of SPECS.md, section "Console", part "6. Configuration", that the web server reads. */
export interface ConsoleSettingsInput {
  /** `console.enabled`. If it is `false`, the web server serves no console. */
  enabled?: boolean;
  /**
   * `console.root`: the directory of the console files, relative to the project root.
   * Without it, the web server serves the built-in console. The application reads it.
   */
  root?: string;
  /**
   * `console.title`: the name of the built-in console. The web server writes it into
   * the page title of `index.html`. It does not change a custom console.
   */
  title?: string;
  /** `console.links`. */
  links?: readonly ConsoleLink[];
  /** `console.csp`: more sources for some directives of the Content-Security-Policy. */
  csp?: ConsoleCspInput;
}

/**
 * The directives of the Content-Security-Policy that `console.csp` can extend. Each
 * value is a list of more sources. No setting changes `default-src`,
 * `frame-ancestors` or `base-uri`.
 */
export interface ConsoleCspInput {
  /** `console.csp.scriptSrc`: `https` sources and hashes. */
  scriptSrc?: readonly string[];
  /** `console.csp.styleSrc`: `https` sources and hashes. */
  styleSrc?: readonly string[];
  /** `console.csp.imgSrc`: `https` sources and `data:`. */
  imgSrc?: readonly string[];
  /** `console.csp.fontSrc`: `https` sources and `data:`. */
  fontSrc?: readonly string[];
  /** `console.csp.mediaSrc`: `https` sources and `data:`. */
  mediaSrc?: readonly string[];
  /** `console.csp.connectSrc`: `https` and `wss` sources. */
  connectSrc?: readonly string[];
}

/** The console settings after `resolveConsoleSettings` checked them. */
export interface ConsoleSettings {
  title: string;
  links: ConsoleLink[];
  /** The value of the `Content-Security-Policy` header of each response. */
  contentSecurityPolicy: string;
}

// `console.root` has no default: without it, the web server serves the built-in console.
export const CONSOLE_SETTING_DEFAULTS = {
  enabled: true,
  title: 'Zelkova',
  links: [],
  csp: { scriptSrc: [], styleSrc: [], imgSrc: [], fontSrc: [], mediaSrc: [], connectSrc: [] },
} as const satisfies Required<Omit<ConsoleSettingsInput, 'root'>>;

/** The default Content-Security-Policy of SPECS.md, section "Console", part 4. */
export const DEFAULT_CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'";

/** The kinds of source that a directive of `console.csp` accepts, besides `https` host sources. */
interface CspDirective {
  key: keyof ConsoleCspInput;
  name: string;
  hash: boolean;
  data: boolean;
  wss: boolean;
  rule: string;
}

const HTTPS_RULE = 'an https source with a host, such as https://cdn.example.com';

// The order of the directives in the header. `script-src` is always in the header.
const CSP_DIRECTIVES: readonly CspDirective[] = [
  { key: 'scriptSrc', name: 'script-src', hash: true, data: false, wss: false, rule: `${HTTPS_RULE}, or a hash, such as 'sha256-<base64>'` },
  { key: 'styleSrc', name: 'style-src', hash: true, data: false, wss: false, rule: `${HTTPS_RULE}, or a hash, such as 'sha256-<base64>'` },
  { key: 'imgSrc', name: 'img-src', hash: false, data: true, wss: false, rule: `${HTTPS_RULE}, or data:` },
  { key: 'fontSrc', name: 'font-src', hash: false, data: true, wss: false, rule: `${HTTPS_RULE}, or data:` },
  { key: 'mediaSrc', name: 'media-src', hash: false, data: true, wss: false, rule: `${HTTPS_RULE}, or data:` },
  { key: 'connectSrc', name: 'connect-src', hash: false, data: false, wss: true, rule: 'an https or wss source with a host, such as https://api.example.com' },
];

// A host, optionally with one `*.` at the start, an optional port and an optional path.
// The path holds no `;`, `,`, quote, space or `*`, so a source cannot start a new
// directive or add a keyword.
const HOST_SOURCE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?(\/[a-z0-9\-._~%/]*)?$/i;
const HASH_SOURCE = /^'sha(256|384|512)-[a-z0-9+/_-]+={0,2}'$/i;

/** True if `source` is a source that the directive accepts. Each other value, such as `*` or `'unsafe-inline'`, is false. */
function isCspSource(directive: CspDirective, source: string): boolean {
  if (directive.data && source === 'data:') return true;
  if (directive.hash && HASH_SOURCE.test(source)) return true;
  const scheme = /^(https|wss):\/\//i.exec(source);
  if (scheme === null || (scheme[1]!.toLowerCase() === 'wss' && !directive.wss)) return false;
  const host = source.slice(scheme[0].length);
  // A wildcard covers the subdomains of one domain, not of a top-level domain such as `*.com`.
  if (host.startsWith('*.') && !/^\*\.[^./:]+\.[^/:]/.test(host)) return false;
  return HOST_SOURCE.test(host);
}

/**
 * Makes the Content-Security-Policy from `console.csp`. Without extra sources, the
 * result is `DEFAULT_CONTENT_SECURITY_POLICY`. A directive without extra sources other
 * than `script-src` is not in the header, so `default-src 'self'` applies to it.
 */
function contentSecurityPolicy(input: unknown): string {
  if (input === undefined) return DEFAULT_CONTENT_SECURITY_POLICY;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw invalid('console.csp', 'The setting console.csp must be an object of lists of sources.');
  }
  const csp = input as Record<string, unknown>;
  const known = new Set<string>(CSP_DIRECTIVES.map((d) => d.key));
  for (const key of Object.keys(csp)) {
    if (!known.has(key)) {
      throw invalid(`console.csp.${key}`, `The setting console.csp.${key} is not known. Use ${[...known].join(', ')}.`);
    }
  }
  const parts = ["default-src 'self'"];
  for (const directive of CSP_DIRECTIVES) {
    const at = `console.csp.${directive.key}`;
    const sources = csp[directive.key] ?? [];
    if (!Array.isArray(sources)) throw invalid(at, `The setting ${at} must be a list of sources.`);
    sources.forEach((source: unknown, index) => {
      if (typeof source !== 'string' || !isCspSource(directive, source)) {
        throw invalid(`${at}.${index}`, `The setting ${at}.${index} must be ${directive.rule}.`);
      }
    });
    if (directive.key === 'scriptSrc' || sources.length > 0) parts.push([directive.name, "'self'", ...sources].join(' '));
  }
  parts.push("frame-ancestors 'none'", "base-uri 'none'");
  return parts.join('; ');
}

/**
 * Checks the console settings.
 * @throws {ZelkovaError} with the code `invalid_input` if `console.title` is empty, if a link has no label, or if its
 * `href` is not a same-origin path or an `https` URL. It also throws if a source of
 * `console.csp` is not valid. Startup then stops.
 */
export function resolveConsoleSettings(input: ConsoleSettingsInput = {}): ConsoleSettings {
  const title = input.title ?? CONSOLE_SETTING_DEFAULTS.title;
  if (typeof title !== 'string' || title.trim() === '') {
    throw invalid('console.title', 'The setting console.title must be a text that is not empty.');
  }
  const links = input.links ?? CONSOLE_SETTING_DEFAULTS.links;
  if (!Array.isArray(links)) throw invalid('console.links', 'The setting console.links must be a list of links.');
  return {
    title,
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
    contentSecurityPolicy: contentSecurityPolicy(input.csp),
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
