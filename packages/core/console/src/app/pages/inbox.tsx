import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import type { AdminAccountPage } from '../../../../src/contracts/views.js';
import { ACCOUNTS_PERMISSION, ADAPTERS_PERMISSION } from '../api.js';
import type { BrowserConnection, Me, RunPage } from '../api.js';
import { LIST_PAGE_SIZE, LIST_REFRESH_MS, api, browserConnectionsQuery, loginViewPath, meQuery, waitingRunsPath } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { formatTime } from '../format.js';
import { renderQuestion } from '../markdown.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

/** The IDs of the suspended people. A connection with a suspended owner has no active owner. */
async function suspendedPeople(signal: AbortSignal): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ kind: 'person', status: 'suspended', limit: '200' });
    if (cursor !== undefined) query.set('cursor', cursor);
    const page = await api.request<AdminAccountPage>(`/v1/admin/accounts?${query.toString()}`, { signal });
    for (const account of page.items) ids.add(account.id);
    cursor = page.next;
  } while (cursor !== undefined);
  return ids;
}

/**
 * The `expired` connections that the person must log in to: each one that the person
 * owns, and for `zelkova:adapters` each one with no active owner. A re-login wait keeps
 * its old owner, so the administrators find such a connection here.
 */
function useExpiredConnections(me: Me | undefined): BrowserConnection[] {
  const permissions = me?.access.permissions ?? [];
  const admin = permissions.includes(ADAPTERS_PERMISSION);
  // An application with no browser module answers 404. The Inbox then shows no connection, and no error.
  const connections = useQuery(browserConnectionsQuery).data ?? [];
  const expired = connections.filter((connection) => connection.inUse && connection.status === 'expired');
  const othersOwn = admin && expired.some((connection) => connection.owner !== null && connection.owner !== me?.account.id);
  const suspended = useQuery({
    queryKey: ['inbox-suspended-people'],
    queryFn: ({ signal }) => suspendedPeople(signal),
    enabled: othersOwn && permissions.includes(ACCOUNTS_PERMISSION),
    refetchInterval: LIST_REFRESH_MS,
  }).data;
  return expired.filter(
    (connection) =>
      (connection.owner !== null && connection.owner === me?.account.id) ||
      (admin && (connection.owner === null || suspended?.has(connection.owner) === true)),
  );
}

/** The `expired` connections, each with a "Log in" link to its login view. */
function ExpiredConnections({ items }: { items: readonly BrowserConnection[] }) {
  return (
    <section aria-labelledby="inbox-expired">
      <SectionTitle id="inbox-expired">{t('inbox.expired')}</SectionTitle>
      <p className="mb-2 text-sm text-muted-foreground">{t('inbox.expiredText')}</p>
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('inbox.column.connection')}</TableHead>
            <TableHead scope="col">{t('inbox.column.expired')}</TableHead>
            <TableHead scope="col">{t('relogin.logIn')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((connection) => (
            <TableRow key={connection.name} data-inbox-connection={connection.name}>
              <TableCell>
                <Link to="/connections/$name" params={{ name: connection.name }} className="underline-offset-4 hover:underline">
                  {connection.name}
                </Link>
              </TableCell>
              <TableCell>{formatTime(connection.expiredAt)}</TableCell>
              <TableCell>
                <Button asChild variant="outline" size="sm">
                  <a href={loginViewPath(connection.name)} aria-label={t('relogin.logInTo', { name: connection.name })}>
                    {t('relogin.logIn')}
                  </a>
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

/**
 * `/inbox`: the runs with an open wait that the person may answer, newest first, from
 * `GET /v1/runs?waiting=mine`. The list refreshes at the list interval while the tab is
 * visible. Each question shows as Markdown without raw HTML. The person answers on the
 * page of the run. From milestone 7, the page also lists the `expired` browser connections
 * that the person must log in to.
 */
export function InboxPage() {
  const expired = useExpiredConnections(useQuery(meQuery).data);
  const runs = useInfiniteQuery({
    queryKey: ['runs', 'waiting', 'inbox'],
    queryFn: ({ pageParam, signal }) => api.request<RunPage>(waitingRunsPath(LIST_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  const items = runs.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <>
      <PageTitle>{t('inbox.title')}</PageTitle>
      {expired.length > 0 && <ExpiredConnections items={expired} />}
      {runs.isPending ? (
        <Loading />
      ) : runs.isError ? (
        <ErrorMessage error={runs.error} />
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">{t('inbox.none')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('inbox.column.question')}</TableHead>
              <TableHead scope="col">{t('inbox.column.workflow')}</TableHead>
              <TableHead scope="col">{t('inbox.column.created')}</TableHead>
              <TableHead scope="col">{t('inbox.column.run')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((run) => (
              <TableRow key={run.id}>
                {/* The question is untrusted text from the workflow. The render removes raw HTML and script. */}
                <TableCell className="markdown max-w-md break-words whitespace-pre-wrap" data-inbox-question>
                  {run.lost?.includes('wait.question') === true ? (
                    <span data-lost="wait.question">{t('run.lostValue')}</span>
                  ) : (
                    renderQuestion(run.wait?.question ?? '')
                  )}
                </TableCell>
                <TableCell>{run.workflow}</TableCell>
                <TableCell>{formatTime(run.createdAt)}</TableCell>
                <TableCell>
                  <Button asChild variant="outline" size="sm">
                    <Link to="/runs/$id" params={{ id: run.id }} aria-label={t('inbox.answerRun', { id: run.id })}>
                      {t('inbox.answer')}
                    </Link>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {runs.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void runs.fetchNextPage()} disabled={runs.isFetchingNextPage}>
          {t('inbox.more')}
        </Button>
      )}
    </>
  );
}
