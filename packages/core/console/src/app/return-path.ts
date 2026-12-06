/** The page of the console that a person sees after sign-in when no safe `return` path exists: the landing page, or Home through its redirect. */
export const HOME_PATH = '/';

/** The paths that the web server keeps for itself. A `return` path cannot point at them. */
const SERVER_PREFIXES = ['/v1', '/auth', '/oauth2', '/jwks', '/mcp', '/.well-known', '/healthz', '/readyz'];

/** The console pages that a `return` path cannot point at, because they come before sign-in. */
const SIGN_IN_PAGES = ['/sign-in', '/invite'];

const MAX_LENGTH = 2_048;

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`);
}

/**
 * Returns the `return` parameter if it is a path of a console page, and `/` otherwise.
 * SPECS.md, section "Console", states that the console ignores a `return` value that
 * points outside the console.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LENGTH) return HOME_PATH;
  // A path must start with one slash. `//host` and `/\host` are links to a different host.
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return HOME_PATH;
  // A control character or a backslash can change how a browser reads the URL.
  if (hasUnsafeCharacter(value)) return HOME_PATH;
  const base = 'http://console.invalid';
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return HOME_PATH;
  }
  if (url.origin !== base) return HOME_PATH;
  const path = url.pathname;
  if (SERVER_PREFIXES.some((prefix) => under(path, prefix))) return HOME_PATH;
  if (SIGN_IN_PAGES.some((prefix) => under(path, prefix))) return HOME_PATH;
  return `${path}${url.search}${url.hash}`;
}

function hasUnsafeCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || char === '\\') return true;
  }
  return false;
}
