import { MutationCache, QueryCache, QueryClient, queryOptions } from '@tanstack/react-query';

import { ApiError, createApiClient } from './api.js';
import type { BrowserConnectionList, ClientGrantList, LinkedIdentityList, LogKind, Me, RunPage, RunStatus, RunView, StartableWorkflow } from './api.js';
import { isUnauthenticated } from './errors.js';
import type { AccountId } from '../../../src/contracts/ids.js';
import type { AdminAccount, AdminAccountPage } from '../../../src/contracts/views.js';

/** The one API client of the console. */
export const api = createApiClient({ fetch: (input, init) => globalThis.fetch(input, init) });

/** Lists refresh at this interval while the tab is visible. */
export const LIST_REFRESH_MS = 15_000;

/** The page size of the lists of the administration pages. */
export const LIST_PAGE_SIZE = 50;

let unauthorized: () => void = () => {};

/** Sets the function that sends the person to sign-in. The router sets it at startup. */
export function onUnauthorized(handler: () => void): void {
  unauthorized = handler;
}

/** Sends the person to sign-in if the error is a `401` of `/v1`. Returns true in that case. */
export function handleUnauthenticated(error: unknown): boolean {
  if (!isUnauthenticated(error)) return false;
  unauthorized();
  return true;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({ onError: (error) => void handleUnauthenticated(error) }),
    mutationCache: new MutationCache({ onError: (error) => void handleUnauthenticated(error) }),
    defaultOptions: {
      queries: {
        // A 4xx answer does not change when the console asks again. The API client already retries a 429 once.
        retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 1,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
}

export const meQuery = queryOptions({
  queryKey: ['me'],
  queryFn: ({ signal }) => api.request<Me>('/v1/me', { signal }),
  staleTime: 60_000,
});

export const workflowsQuery = queryOptions({
  queryKey: ['workflows'],
  queryFn: async ({ signal }) => (await api.request<{ items: StartableWorkflow[] }>('/v1/workflows', { signal })).items,
  refetchInterval: LIST_REFRESH_MS,
});

/**
 * The runs that `GET /v1/runs` lists: the own runs, the runs of each account, or the
 * runs of one account by its ID. The last two need `zelkova:runs-all`.
 */
export type RunScope = 'mine' | 'all' | AccountId;

export function runsPath(limit: number, cursor?: string, scope: RunScope = 'mine'): string {
  const query = new URLSearchParams({ limit: String(limit) });
  if (scope === 'all') query.set('all', 'true');
  else if (scope !== 'mine') query.set('account', scope);
  if (cursor !== undefined) query.set('cursor', cursor);
  return `/v1/runs?${query.toString()}`;
}

export function recentRunsQuery(limit: number) {
  return queryOptions({
    queryKey: ['runs', 'recent', limit],
    queryFn: ({ signal }) => api.request<RunPage>(runsPath(limit), { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
}

/**
 * The newest run of the person for one workflow, or `null` if the person has no run of it.
 * The key is not below `runs`. A start waits for the refresh of `runs`, and it must not wait for this list.
 */
export function latestRunQuery(workflow: string) {
  return queryOptions({
    queryKey: ['latest-run', workflow],
    queryFn: async ({ signal }) => (await api.request<RunPage>(`/v1/runs?${new URLSearchParams({ workflow, limit: '1' }).toString()}`, { signal })).items[0] ?? null,
    refetchInterval: LIST_REFRESH_MS,
  });
}

/** The path of `GET /v1/runs?waiting=mine`: the runs with an open wait that the person may answer. */
export function waitingRunsPath(limit: number, cursor?: string): string {
  const query = new URLSearchParams({ waiting: 'mine', limit: String(limit) });
  if (cursor !== undefined) query.set('cursor', cursor);
  return `/v1/runs?${query.toString()}`;
}

/** The first page of the runs that wait for the person. Home shows their count. */
export function waitingRunsQuery(limit: number) {
  return queryOptions({
    queryKey: ['runs', 'waiting', 'first', limit],
    queryFn: ({ signal }) => api.request<RunPage>(waitingRunsPath(limit), { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
}

/** With `waitSeconds`, the path long-polls. With `status` as well, the poll ends when the status differs from it. */
export function runPath(id: string, waitSeconds?: number, status?: RunStatus): string {
  const base = `/v1/runs/${encodeURIComponent(id)}`;
  if (waitSeconds === undefined) return base;
  const query = new URLSearchParams({ wait: String(waitSeconds) });
  if (status !== undefined) query.set('status', status);
  return `${base}?${query.toString()}`;
}

export function runQuery(id: string) {
  return queryOptions({
    queryKey: ['run', id],
    queryFn: ({ signal }) => api.request<RunView>(runPath(id), { signal }),
  });
}

/** The path of `GET /v1/runs/<id>/steps`. */
export function runStepsPath(id: string): string {
  return `${runPath(id)}/steps`;
}

/** The path of `GET /v1/runs/<id>/sections`. */
export function runSectionsPath(id: string): string {
  return `${runPath(id)}/sections`;
}

/** The path of `POST /v1/runs/<id>/cancel`. */
export function runCancelPath(id: string): string {
  return `${runPath(id)}/cancel`;
}

/** The filters of the Logs page. An empty value is no filter. `since` and `until` are ISO 8601 times. */
export interface LogFilters {
  kind?: LogKind;
  account?: string;
  run?: string;
  workflow?: string;
  since?: string;
  until?: string;
}

/** The path of `GET /v1/admin/logs` with the filters, the page size and the cursor. */
export function logsPath(filters: LogFilters, limit: number, cursor?: string): string {
  const query = new URLSearchParams();
  for (const name of ['kind', 'account', 'run', 'workflow', 'since', 'until'] as const) {
    const value = filters[name];
    if (value !== undefined && value !== '') query.set(name, value);
  }
  query.set('limit', String(limit));
  if (cursor !== undefined) query.set('cursor', cursor);
  return `/v1/admin/logs?${query.toString()}`;
}

/** The path of `GET /v1/runs/<id>/logs` with the page size and the cursor. */
export function runLogsPath(id: string, limit: number, cursor?: string): string {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) query.set('cursor', cursor);
  return `${runPath(id)}/logs?${query.toString()}`;
}

/**
 * The path of `GET /v1/admin/accounts` with the kind, the page size and the cursor. The
 * People page lists the person accounts or the service accounts.
 */
export function accountsPath(kind: 'person' | 'service', limit: number, cursor?: string): string {
  const query = new URLSearchParams({ kind, limit: String(limit) });
  if (cursor !== undefined) query.set('cursor', cursor);
  return `/v1/admin/accounts?${query.toString()}`;
}

/** Each account of the instance: the service accounts first, then the people. It needs `zelkova:accounts`. */
export async function allAccounts(signal: AbortSignal): Promise<AdminAccount[]> {
  const items: AdminAccount[] = [];
  for (const kind of ['service', 'person'] as const) {
    let cursor: string | undefined;
    do {
      const page = await api.request<AdminAccountPage>(accountsPath(kind, 200, cursor), { signal });
      items.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
  }
  return items;
}

/** The display name of an account, with the service name or the email. */
export function accountLabel(account: AdminAccount): string {
  const detail = account.kind === 'service' ? account.serviceName : account.email;
  return detail === null ? account.displayName : `${account.displayName} (${detail})`;
}

/** The path of one account under `/v1/admin/accounts`, with an optional action, for example `suspend`. */
export function accountPath(id: string, action?: 'suspend' | 'reactivate' | 'invitation' | 'credentials' | 'links' | 'system-role'): string {
  const base = `/v1/admin/accounts/${encodeURIComponent(id)}`;
  return action === undefined ? base : `${base}/${action}`;
}

/** The path of `PUT` and `DELETE /v1/admin/accounts/<id>/roles/<role>`. */
export function accountRolePath(id: string, role: string): string {
  return `${accountPath(id)}/roles/${encodeURIComponent(role)}`;
}

/** The path of `DELETE /v1/admin/credentials/<id>`: the revoke of a credential of a service account. */
export function credentialPath(id: string): string {
  return `/v1/admin/credentials/${encodeURIComponent(id)}`;
}

/** The path of `DELETE /v1/admin/links/<id>`: an administrator removes the link of a chat account. */
export function adminLinkPath(id: string): string {
  return `/v1/admin/links/${encodeURIComponent(id)}`;
}

/** The path of `GET /v1/admin/link-blocks` with the page size and the cursor. */
export function linkBlockPagePath(limit: number, cursor?: string): string {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) query.set('cursor', cursor);
  return `/v1/admin/link-blocks?${query.toString()}`;
}

/** The path of `DELETE /v1/admin/link-blocks` with the chat account of the block. */
export function linkBlocksPath(chatAccount: { provider: string; tenant: string; externalId: string }): string {
  return `/v1/admin/link-blocks?${new URLSearchParams(chatAccount).toString()}`;
}

/** The path of `/v1/admin/adapters`, of one registration with an ID, and of its rotation with `rotate`. */
export function adaptersPath(id?: string, action?: 'rotate'): string {
  if (id === undefined) return '/v1/admin/adapters';
  const base = `/v1/admin/adapters/${encodeURIComponent(id)}`;
  return action === undefined ? base : `${base}/${action}`;
}

/** The path of `/v1/admin/schedules`, of one schedule with an ID, and of its `fire` or `firings` route. */
export function schedulesPath(id?: string, action?: 'fire' | 'firings'): string {
  if (id === undefined) return '/v1/admin/schedules';
  const base = `/v1/admin/schedules/${encodeURIComponent(id)}`;
  return action === undefined ? base : `${base}/${action}`;
}

/** The path of `GET /v1/me/grants`, or of `DELETE /v1/me/grants/<id>` with an ID. */
export function grantsPath(id?: string): string {
  return id === undefined ? '/v1/me/grants' : `/v1/me/grants/${encodeURIComponent(id)}`;
}

/** The client grants of the person, the newest first. The list also holds the revoked grants. */
export const grantsQuery = queryOptions({
  queryKey: ['me-grants'],
  queryFn: async ({ signal }) => (await api.request<ClientGrantList>(grantsPath(), { signal })).items,
  refetchInterval: LIST_REFRESH_MS,
});

/** The path of `GET /v1/me/link-challenges/<token>`, or of its `confirm` route. */
export function linkChallengePath(token: string, action?: 'confirm'): string {
  const base = `/v1/me/link-challenges/${encodeURIComponent(token)}`;
  return action === undefined ? base : `${base}/${action}`;
}

/** The path of `GET /v1/me/links`, or of `DELETE /v1/me/links/<id>` with an ID. */
export function linksPath(id?: string): string {
  return id === undefined ? '/v1/me/links' : `/v1/me/links/${encodeURIComponent(id)}`;
}

/** The path of `POST /v1/me/links/callback`: the end of a link from Zelkova. */
export const LINK_CALLBACK_API_PATH = '/v1/me/links/callback';

/** The chat accounts that are linked to the person, the newest first. */
export const linksQuery = queryOptions({
  queryKey: ['me-links'],
  queryFn: async ({ signal }) => (await api.request<LinkedIdentityList>(linksPath(), { signal })).items,
  refetchInterval: LIST_REFRESH_MS,
});

/** The path of `/v1/browser-connections`, of one connection, and of one of its routes. */
export function browserConnectionsPath(name?: string, action?: 'session' | 'session-file-keys' | 'session-file'): string {
  if (name === undefined) return '/v1/browser-connections';
  const base = `/v1/browser-connections/${encodeURIComponent(name)}`;
  return action === undefined ? base : `${base}/${action}`;
}

/** The path of the login view of a browser connection (#417). */
export function loginViewPath(name: string): string {
  return `/connections/${encodeURIComponent(name)}/login`;
}

/** The `ws:` or `wss:` URL of the login view WebSocket on the origin of the page, with the viewport. */
export function loginViewSocketUrl(name: string, viewport: { width: number; height: number }, page: string): string {
  const url = new URL(`${browserConnectionsPath(name)}/login-view`, page);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ width: String(viewport.width), height: String(viewport.height) }).toString();
  return url.toString();
}

/**
 * The browser connections that the person owns, or each connection for `zelkova:adapters`.
 * The sidebar, the Inbox and the Connections page share this query. An application with
 * no browser module answers `404`.
 */
export const browserConnectionsQuery = queryOptions({
  queryKey: ['browser-connections'],
  queryFn: async ({ signal }) => (await api.request<BrowserConnectionList>(browserConnectionsPath(), { signal })).items,
  refetchInterval: LIST_REFRESH_MS,
});
