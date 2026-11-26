import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { defaultSleep, isFinished } from '../api.js';
import type { RunView } from '../api.js';
import { api, handleUnauthenticated, runPath, runQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle, StatusBadge, ValueText } from '../components.js';
import { followRun } from '../follow.js';
import { formatDuration, formatTime } from '../format.js';
import { t } from '../messages.js';

function Field({ label, value }: { label: string; value: string | null }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{value ?? t('run.notSet')}</dd>
    </>
  );
}

/**
 * `/runs/<id>`: the status, the times, and the result or the error of one run. While
 * the run is unfinished, the page follows it with `GET /v1/runs/<id>?wait=30`, or
 * with `?wait=1` while the run is `queued`.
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
      read: (wait, signal) => api.request<RunView>(runPath(id, wait), { signal }),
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
    </>
  );
}
