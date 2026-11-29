import { useInfiniteQuery } from '@tanstack/react-query';

import type { RunPage } from '../api.js';
import { LIST_REFRESH_MS, api, runsPath } from '../client.js';
import { ErrorMessage, Loading, PageTitle, RunTable } from '../components.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';

const PAGE_SIZE = 50;

/** `/runs`: the runs of the person, newest first. */
export function RunsPage() {
  const runs = useInfiniteQuery({
    queryKey: ['runs', 'all'],
    queryFn: ({ pageParam, signal }) => api.request<RunPage>(runsPath(PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  const items = runs.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <>
      <PageTitle>{t('runs.title')}</PageTitle>
      {runs.isPending ? (
        <Loading />
      ) : runs.isError ? (
        <ErrorMessage error={runs.error} />
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">{t('runs.none')}</p>
      ) : (
        <RunTable runs={items} />
      )}
      {runs.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void runs.fetchNextPage()} disabled={runs.isFetchingNextPage}>
          {t('runs.more')}
        </Button>
      )}
    </>
  );
}
