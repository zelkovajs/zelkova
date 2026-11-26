import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { defaultSleep, isFinished } from '../api.js';
import type { RunView } from '../api.js';
import { api, handleUnauthenticated, runPath, runQuery } from '../client.js';
import { ErrorMessage, Loading, StatusBadge, ValueText } from '../components.js';
import { followRun } from '../follow.js';
import { formatDuration, formatTime } from '../format.js';
import { t } from '../messages.js';

function Field({ label, value }: { label: string; value: string | null }) {
  return (
    <>
      <dt>{label}</dt>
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
        <h1>{t('run.title', { id })}</h1>
        <ErrorMessage error={run.error} />
      </>
    );
  }

  const view = run.data;
  return (
    <>
      <h1>{t('run.title', { id: view.id })}</h1>
      <dl className="fields">
        <Field label={t('run.workflow')} value={`${view.workflow} (${t('workflows.version', { version: view.workflowVersion })})`} />
        <dt>{t('run.status')}</dt>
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
      {!isFinished(view.status) && <p className="muted">{t('run.following')}</p>}
      {followFailed && (
        <div className="error" role="alert">
          <p>{t('run.followFailed')}</p>
        </div>
      )}
      {view.error !== undefined && (
        <section aria-labelledby="run-error">
          <h2 id="run-error">{t('run.error')}</h2>
          <p>
            <code>{view.error.code}</code>
            {view.error.step !== null && <> · {t('run.errorStep', { step: view.error.step })}</>}
          </p>
          <ValueText value={view.error.message} label={t('run.error')} />
        </section>
      )}
      {view.status === 'succeeded' && (
        <section aria-labelledby="run-result">
          <h2 id="run-result">{t('run.result')}</h2>
          {view.result === undefined ? <p>{t('run.noResult')}</p> : <ValueText value={view.result} label={t('run.result')} />}
        </section>
      )}
    </>
  );
}
