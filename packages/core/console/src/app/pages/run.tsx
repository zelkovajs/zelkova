import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { defaultSleep, isFinished } from '../api.js';
import type { LogPage, RunStatus, RunView } from '../api.js';
import { LIST_REFRESH_MS, api, handleUnauthenticated, runLogsPath, runPath, runQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle, StatusBadge, ValueText } from '../components.js';
import { followRun } from '../follow.js';
import { formatDuration, formatTime } from '../format.js';
import { LogTable } from '../log-table.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';

const LOGS_PAGE_SIZE = 50;

function Field({ label, value }: { label: string; value: string | null }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{value ?? t('run.notSet')}</dd>
    </>
  );
}

/**
 * The log entries of the run, newest first, from `GET /v1/runs/<id>/logs`. The list
 * refreshes at the list interval, and at once when the status of the run changes.
 */
function RunLogs({ id, status }: { id: string; status: RunStatus }) {
  const queryClient = useQueryClient();
  const logs = useInfiniteQuery({
    queryKey: ['run-logs', id],
    queryFn: ({ pageParam, signal }) => api.request<LogPage>(runLogsPath(id, LOGS_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  const shown = useRef(status);
  useEffect(() => {
    if (shown.current === status) return;
    shown.current = status;
    void queryClient.invalidateQueries({ queryKey: ['run-logs', id] });
  }, [id, status, queryClient]);
  const items = logs.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <section aria-labelledby="run-logs">
      <SectionTitle id="run-logs">{t('run.logs')}</SectionTitle>
      {logs.isPending ? (
        <Loading />
      ) : logs.isError ? (
        <ErrorMessage error={logs.error} />
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">{t('run.noLogs')}</p>
      ) : (
        <LogTable entries={items} showRun={false} />
      )}
      {logs.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void logs.fetchNextPage()} disabled={logs.isFetchingNextPage}>
          {t('logs.more')}
        </Button>
      )}
    </section>
  );
}

/**
 * `/runs/<id>`: the status, the times, the result or the error, and the logs of one run. While
 * the run is unfinished, the page follows it with `GET /v1/runs/<id>?wait=30&status=<status>`.
 */
export function RunPage({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const run = useQuery(runQuery(id));
  const [followFailed, setFollowFailed] = useState(false);
  const unfinished = run.data !== undefined && !isFinished(run.data.status);

  useEffect(() => {
    const initial = queryClient.getQueryData<RunView>(['run', id]);
    if (!unfinished || initial === undefined) return;
    const stop = new AbortController();
    void followRun({
      initial,
      read: (wait, status, signal) => api.request<RunView>(runPath(id, wait, status), { signal }),
      onRun: (next) => {
        setFollowFailed(false);
        queryClient.setQueryData(['run', id], next);
        if (isFinished(next.status)) void queryClient.invalidateQueries({ queryKey: ['runs'] });
      },
      onError: (error) => {
        if (handleUnauthenticated(error)) return 'stop';
        setFollowFailed(true);
        return 'retry';
      },
      signal: stop.signal,
      sleep: defaultSleep,
      now: () => Date.now(),
    });
    return () => stop.abort();
  }, [id, unfinished, queryClient]);

  if (run.isPending) return <Loading />;
  if (run.isError) {
    return (
      <>
        <PageTitle>{t('run.title', { id })}</PageTitle>
        <ErrorMessage error={run.error} />
      </>
    );
  }

  const view = run.data;
  return (
    <>
      <PageTitle>{t('run.title', { id: view.id })}</PageTitle>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
        <Field label={t('run.workflow')} value={`${view.workflow} (${t('workflows.version', { version: view.workflowVersion })})`} />
        <dt className="text-muted-foreground">{t('run.status')}</dt>
        <dd>
          <StatusBadge status={view.status} />
        </dd>
        <Field label={t('run.trigger')} value={view.trigger} />
        <Field label={t('run.created')} value={formatTime(view.createdAt)} />
        <Field label={t('run.started')} value={formatTime(view.startedAt)} />
        <Field label={t('run.finished')} value={formatTime(view.finishedAt)} />
        <Field label={t('run.duration')} value={formatDuration(view.startedAt, view.finishedAt)} />
        {view.cancelReason !== undefined && <Field label={t('run.cancelReason')} value={view.cancelReason} />}
      </dl>
      {!isFinished(view.status) && <p className="mt-4 text-sm text-muted-foreground">{t('run.following')}</p>}
      {followFailed && (
        <ErrorAlert>
          <p>{t('run.followFailed')}</p>
        </ErrorAlert>
      )}
      {view.error !== undefined && (
        <section aria-labelledby="run-error">
          <SectionTitle id="run-error">{t('run.error')}</SectionTitle>
          <p className="mb-2 text-sm">
            <code className="font-mono">{view.error.code}</code>
            {view.error.step !== null && <> · {t('run.errorStep', { step: view.error.step })}</>}
          </p>
          <ValueText value={view.error.message} label={t('run.error')} />
        </section>
      )}
      {view.status === 'succeeded' && (
        <section aria-labelledby="run-result">
          <SectionTitle id="run-result">{t('run.result')}</SectionTitle>
          {view.result === undefined ? <p>{t('run.noResult')}</p> : <ValueText value={view.result} label={t('run.result')} />}
        </section>
      )}
      <RunLogs id={view.id} status={view.status} />
    </>
  );
}
