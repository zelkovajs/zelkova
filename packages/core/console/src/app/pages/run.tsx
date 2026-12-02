import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';

import { AnswerForm } from '../answer-form.js';
import { ApiError, defaultSleep, isFinished } from '../api.js';
import type { LogPage, RunStatus, RunView } from '../api.js';
import { LIST_REFRESH_MS, api, handleUnauthenticated, runLogsPath, runPath, runQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle, StatusBadge, ValueText } from '../components.js';
import { followRun } from '../follow.js';
import { formatDuration, formatTime } from '../format.js';
import { LogTable } from '../log-table.js';
import { t } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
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

/** What the page tells the person after an answer: a success, or a `409`. */
type AnswerNotice = 'answered' | 'conflict';

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** The notice after an answer. The text says what happened, and it is not an error. */
function AnswerNoticeAlert({ notice, hidden }: { notice: AnswerNotice; hidden: boolean }) {
  return (
    <Alert className="my-4" data-answer-notice={notice}>
      <AlertDescription>
        <p>{notice === 'answered' ? t('answer.done') : t('answer.conflict')}</p>
        {hidden && <p>{t('answer.hidden')}</p>}
      </AlertDescription>
    </Alert>
  );
}

/**
 * The open wait of the run: the question as text, and the answer form if `mayAnswer`
 * is true. The question can hold text from a model or from the data of an
 * organization, so React shows it as text and never as HTML.
 */
function OpenWait({
  view,
  onAnswered,
  onConflict,
}: {
  view: RunView & { wait: NonNullable<RunView['wait']> };
  onAnswered(run: RunView): void;
  onConflict(): void;
}) {
  const { wait } = view;
  return (
    <section aria-labelledby="run-question">
      <SectionTitle id="run-question">{t('answer.question')}</SectionTitle>
      <p className="mb-4 break-words whitespace-pre-wrap" data-wait-question>
        {wait.question}
      </p>
      {wait.mayAnswer ? (
        <AnswerForm key={wait.id} runId={view.id} wait={wait} onAnswered={onAnswered} onConflict={onConflict} />
      ) : (
        <p className="text-sm text-muted-foreground">{t('answer.notYours')}</p>
      )}
    </section>
  );
}

/**
 * `/runs/<id>`: the status, the times, the result or the error, the open wait, and the
 * logs of one run. While the run is unfinished, the page follows it with
 * `GET /v1/runs/<id>?wait=30&status=<status>`.
 *
 * A person who answers a wait, and who did not start the run, cannot see the run after
 * the answer. The server then answers `404`. After an answer, the page shows the notice
 * and stops in place of the message "Not found or not yours".
 */
export function RunPage({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const run = useQuery(runQuery(id));
  const [followFailed, setFollowFailed] = useState(false);
  const [notice, setNotice] = useState<AnswerNotice | undefined>(undefined);
  // The follow loop reads the notice in a callback, so it reads the ref and not the state.
  const noticeRef = useRef<AnswerNotice | undefined>(undefined);
  const [hidden, setHidden] = useState(false);
  const unfinished = run.data !== undefined && !isFinished(run.data.status) && !hidden;

  const answered = (next: RunView): void => {
    noticeRef.current = 'answered';
    setNotice('answered');
    queryClient.setQueryData(['run', id], next);
    void queryClient.invalidateQueries({ queryKey: ['runs'] });
  };
  // SPECS.md, section "Console", part 5: a 409 on an answer reloads the run and tells the person.
  const conflicted = (): void => {
    noticeRef.current = 'conflict';
    setNotice('conflict');
    void queryClient.invalidateQueries({ queryKey: ['run', id] });
    void queryClient.invalidateQueries({ queryKey: ['runs'] });
  };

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
        if (noticeRef.current !== undefined && isNotFound(error)) {
          setHidden(true);
          return 'stop';
        }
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
  if (notice !== undefined && (hidden || (run.isError && isNotFound(run.error)))) {
    return (
      <>
        <PageTitle>{t('run.title', { id })}</PageTitle>
        <AnswerNoticeAlert notice={notice} hidden />
        <Button asChild variant="link" className="px-0">
          <Link to="/inbox">{t('answer.backToInbox')}</Link>
        </Button>
      </>
    );
  }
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
      {notice !== undefined && <AnswerNoticeAlert notice={notice} hidden={false} />}
      {view.wait !== undefined && <OpenWait view={{ ...view, wait: view.wait }} onAnswered={answered} onConflict={conflicted} />}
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
