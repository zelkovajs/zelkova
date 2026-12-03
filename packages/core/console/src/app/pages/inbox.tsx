import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import type { RunPage } from '../api.js';
import { LIST_PAGE_SIZE, LIST_REFRESH_MS, api, waitingRunsPath } from '../client.js';
import { ErrorMessage, Loading, PageTitle } from '../components.js';
import { formatTime } from '../format.js';
import { renderQuestion } from '../markdown.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

/**
 * `/inbox`: the runs with an open wait that the person may answer, newest first, from
 * `GET /v1/runs?waiting=mine`. The list refreshes at the list interval while the tab is
 * visible. Each question shows as Markdown without raw HTML. The person answers on the
 * page of the run.
 */
export function InboxPage() {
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
                  {renderQuestion(run.wait?.question ?? '')}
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
