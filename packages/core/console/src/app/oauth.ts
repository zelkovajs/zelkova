/**
 * The parts of an OAuth authorization that `/sign-in` and `/consent` share. SPECS.md,
 * section "Console", part 2, states the contract of the two pages.
 */

/** The location of the first page load, before the router changes the URL. */
export interface PageLocation {
  pathname: string;
  /** The query with the leading `?`, or an empty string. */
  search: string;
}

/**
 * The router writes the query of the URL again at its start. That form joins a
 * repeated value, such as `resource`, into one value. So the console keeps the query
 * of the first page load. The server sends a person to `/sign-in` and `/consent` with
 * a full page load, so that query is the signed query.
 */
const firstLoad: PageLocation = ((location: PageLocation | undefined) => ({
  pathname: location?.pathname ?? '',
  search: location?.search ?? '',
}))((globalThis as { location?: PageLocation }).location);

/**
 * The signed authorization query of the page at `pathname`, without the leading `?`.
 * The value is exactly the query that the server sent. The page must not change it.
 * Returns `undefined` if the first page load was a different page or holds no `sig`.
 */
export function signedQuery(pathname: string, location: PageLocation = firstLoad): string | undefined {
  if (location.pathname !== pathname) return undefined;
  const query = location.search.startsWith('?') ? location.search.slice(1) : location.search;
  const sigs = new URLSearchParams(query).getAll('sig');
  return sigs.length === 1 && sigs[0] !== '' ? query : undefined;
}

/** The values of the signed query that the consent page reads. */
export interface Authorization {
  /** The URL of the Client ID Metadata Document. */
  clientId: string;
  scope: string;
  resources: string[];
  redirectUri: string;
}

/** Reads the values of the consent page. Returns `undefined` if `client_id` or `redirect_uri` is absent. */
export function authorizationOf(query: string): Authorization | undefined {
  const params = new URLSearchParams(query);
  const clientId = params.get('client_id');
  const redirectUri = params.get('redirect_uri');
  if (clientId === null || clientId === '' || redirectUri === null || redirectUri === '') return undefined;
  return { clientId, scope: params.get('scope') ?? '', resources: params.getAll('resource'), redirectUri };
}

/** The host of a redirect URI, for example `127.0.0.1:43117`. A value that is not a URL stays as it is. */
export function redirectHost(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.host === '' ? url.protocol : url.host;
  } catch {
    return redirectUri;
  }
}

/** The namespace that a client never gets. SPECS.md, section "Identity", part 4. */
const SESSION_ONLY_NAMESPACE = 'zelkova';

/** One namespace of the checklist, with its permissions in order. */
export interface PermissionGroup {
  namespace: string;
  permissions: string[];
}

/**
 * The permissions, grouped by namespace. The groups and the permissions in each group
 * are in alphabetical order. A value without a namespace is not a permission, so the
 * list leaves it out.
 */
export function permissionGroups(permissions: readonly string[]): PermissionGroup[] {
  const groups = new Map<string, Set<string>>();
  for (const permission of permissions) {
    const at = permission.indexOf(':');
    if (at <= 0) continue;
    const namespace = permission.slice(0, at);
    const group = groups.get(namespace) ?? new Set<string>();
    group.add(permission);
    groups.set(namespace, group);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([namespace, group]) => ({ namespace, permissions: [...group].sort() }));
}

/**
 * The permissions that a person can give to a client, grouped by namespace. The list
 * leaves out the `zelkova:` namespace, because a grant never carries it.
 */
export function grantableGroups(permissions: readonly string[]): PermissionGroup[] {
  return permissionGroups(permissions).filter((group) => group.namespace !== SESSION_ONLY_NAMESPACE);
}

/** The body `{ "redirect": true, "url" }` of the OAuth steps of `/auth`. */
export function redirectUrlOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { redirect, url } = body as { redirect?: unknown; url?: unknown };
  return redirect === true && typeof url === 'string' && url !== '' ? url : undefined;
}

/** Schemes that run code or read local data in the browser. The console never opens them. */
const UNSAFE_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'blob:', 'file:']);

/**
 * Returns true if the console can open the URL of an OAuth step. The server checks
 * the redirect URI of the client. This check also refuses a URL that runs a script.
 */
export function isSafeRedirect(url: string, base: string): boolean {
  try {
    return !UNSAFE_SCHEMES.has(new URL(url, base).protocol);
  } catch {
    return false;
  }
}

/** The server sent no URL that the console can open. */
export class NoRedirectError extends Error {
  override readonly name = 'NoRedirectError';
}

/** The `invalid_signature` code: the signed query changed or expired. */
export const INVALID_SIGNATURE = 'invalid_signature';
