import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';

import { AnswerForm } from '../answer-form.js';
import { ADAPTERS_PERMISSION, ApiError, CANCEL_REASONS, defaultSleep, isFinished } from '../api.js';
import type { CancelReason, LogPage, RunStatus, RunView, SectionView, StepView } from '../api.js';
import {
  LIST_REFRESH_MS,
  api,
  handleUnauthenticated,
  loginViewPath,
  meQuery,
  runCancelPath,
  runLogsPath,
  runPath,
  runQuery,
  runSectionsPath,
  runStepsPath,
} from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle, StatusBadge, ValueText } from '../components.js';
import { followRun } from '../follow.js';
import { formatDuration, formatTime } from '../format.js';
import { LogTable } from '../log-table.js';
import { renderQuestion } from '../markdown.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { SectionDiagram } from '../section-diagram.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import type { BadgeVariant } from '../components.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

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
 *
 * Only the starter and an administrator may read the logs. Each other person gets a
 * `404`, for example a person who may only answer the wait. That person sees no Logs
 * section and no error message, and the page stops the refresh.
 */
function RunLogs({ id, status }: { id: string; status: RunStatus }) {
  const queryClient = useQueryClient();
  const logs = useInfiniteQuery({
    queryKey: ['run-logs', id],
    queryFn: ({ pageParam, signal }) => api.request<LogPage>(runLogsPath(id, LOGS_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : LIST_REFRESH_MS),
  });
  const shown = useRef(status);
  useEffect(() => {
    if (shown.current === status) return;
    shown.current = status;
    void queryClient.invalidateQueries({ queryKey: ['run-logs', id] });
  }, [id, status, queryClient]);
  const items = logs.data?.pages.flatMap((page) => page.items) ?? [];
  if (logs.isError && isNotFound(logs.error)) return null;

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
 * The text of a cancel reason. The catalog names each known reason. A starter can give
 * a reason of their own, and the page shows such a reason as text.
 */
function cancelReasonText(reason: string): string {
  return (CANCEL_REASONS as readonly string[]).includes(reason)
    ? t(`run.cancelReason.${reason as CancelReason}` as MessageKey)
    : reason;
}

/**
 * The models that the run can use after it read a restricted data context.
 * An empty list states that the run can use no model.
 */
function RestrictedModels({ models }: { models: readonly string[] }) {
  return (
    <>
      <dt className="text-muted-foreground">{t('run.restrictedModels')}</dt>
      <dd data-run-restriction={models.join(',')}>
        {models.length === 0 ? (
          <Badge variant="destructive">{t('run.noModel')}</Badge>
        ) : (
          models.map((model) => (
            <Badge key={model} variant="secondary" className="mr-1 font-mono">
              {model}
            </Badge>
          ))
        )}
      </dd>
    </>
  );
}

const STEP_VARIANTS: Record<StepView['status'], BadgeVariant> = {
  completed: 'default',
  retrying: 'secondary',
  failed: 'destructive',
};

/**
 * The steps of the run from `GET /v1/runs/<id>/steps`: each step with its status, its
 * attempts, its times, and its saved result or its error code. The result shows as text
 * or as formatted JSON, never as HTML.
 */
function RunSteps({ steps }: { steps: UseQueryResult<StepView[]> }) {
  const items = steps.data ?? [];
  return (
    <section aria-labelledby="run-steps">
      <SectionTitle id="run-steps">{t('run.steps')}</SectionTitle>
      {steps.isPending ? (
        <Loading />
      ) : steps.isError ? (
        <ErrorMessage error={steps.error} />
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">{t('run.noSteps')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('run.step.column.name')}</TableHead>
              <TableHead scope="col">{t('run.step.column.status')}</TableHead>
              <TableHead scope="col">{t('run.step.column.attempts')}</TableHead>
              <TableHead scope="col">{t('run.step.column.started')}</TableHead>
              <TableHead scope="col">{t('run.step.column.finished')}</TableHead>
              <TableHead scope="col">{t('run.step.column.result')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((step) => (
              <TableRow key={step.name} data-step={step.name}>
                <TableCell className="font-mono">{step.name}</TableCell>
                <TableCell>
                  <Badge variant={STEP_VARIANTS[step.status]} data-step-status={step.status}>
                    {t(`run.step.status.${step.status}`)}
                  </Badge>
                </TableCell>
                <TableCell data-step-attempts>{step.attempts}</TableCell>
                <TableCell>{formatTime(step.startedAt)}</TableCell>
                <TableCell>{formatTime(step.finishedAt) ?? t('run.notSet')}</TableCell>
                <TableCell className="max-w-md whitespace-normal">
                  {step.lost?.includes('result') === true ? (
                    <span data-lost="result">{t('run.lostValue')}</span>
                  ) : step.result !== undefined ? (
                    <ValueText value={step.result} label={t('run.step.result', { name: step.name })} />
                  ) : step.errorCode !== undefined ? (
                    <code className="font-mono">{step.errorCode}</code>
                  ) : (
                    t('run.notSet')
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/**
 * Reads the steps or the sections of the run. The list refreshes at once when the status
 * of the run changes, and at the list interval while the run is unfinished, because a
 * retry or a new section does not change the status.
 *
 * Only the starter and an administrator may read the steps. Each other person gets a
 * `404`, so the same answer also tells the page to show no Cancel button.
 */
export function useRunList<T>(kind: 'run-steps' | 'run-sections', path: string, status: RunStatus | undefined) {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: [kind, path],
    queryFn: async ({ signal }) => (await api.request<{ items: T[] }>(path, { signal })).items,
    enabled: status !== undefined,
    refetchInterval: status !== undefined && !isFinished(status) ? LIST_REFRESH_MS : false,
  });
  const shown = useRef(status);
  useEffect(() => {
    if (shown.current === status) return;
    shown.current = status;
    if (status !== undefined) void queryClient.invalidateQueries({ queryKey: [kind, path] });
  }, [kind, path, status, queryClient]);
  return list;
}

/** The diagram of the sections. A run with no section shows nothing. */
function RunSections({ sections, status }: { sections: UseQueryResult<SectionView[]>; status: RunStatus }) {
  if (sections.isPending || (sections.isError && isNotFound(sections.error)) || sections.data?.length === 0) return null;
  return (
    <section aria-labelledby="run-sections">
      <SectionTitle id="run-sections">{t('run.sections')}</SectionTitle>
      {sections.isError ? <ErrorMessage error={sections.error} /> : <SectionDiagram items={sections.data} status={status} />}
    </section>
  );
}

/**
 * The confirmation of a cancel. It names the run and its workflow. The page keeps it
 * only in React state, so a sign-in after a `401` does not open it again, and nothing
 * sends the cancel without a second click.
 */
function CancelDialog({
  view,
  pending,
  onConfirm,
  onClose,
}: {
  view: RunView;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog aria-labelledby="cancel-title" aria-describedby="cancel-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="cancel-title">{t('run.cancelTitle', { id: view.id })}</DialogTitle>
        <DialogDescription id="cancel-text">{t('run.cancelText', { id: view.id, workflow: view.workflow })}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('run.cancelKeep')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {pending ? t('run.cancelPending') : t('run.cancelConfirm', { id: view.id })}
        </Button>
      </DialogFooter>
    </Dialog>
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
 * The open wait of the run: the question as Markdown, and the answer form if
 * `mayAnswer` is true. A re-login wait shows a "Log in" link to the login view in
 * place of the form. The question can hold text from a model or from the data of an
 * organization. So the render removes raw HTML and script, and keeps only a safe link.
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
  // The rule of a re-login wait names one account. Each person with zelkova:adapters can also log in and end it.
  const permissions = useQuery(meQuery).data?.access.permissions ?? [];
  const mayLogIn = wait.mayAnswer || permissions.includes(ADAPTERS_PERMISSION);
  return (
    <section aria-labelledby="run-question">
      <SectionTitle id="run-question">{t('answer.question')}</SectionTitle>
      {view.lost?.includes('wait.question') === true ? (
        <p className="mb-4" data-lost="wait.question">
          {t('run.lostValue')}
        </p>
      ) : (
        <div className="markdown mb-4 break-words whitespace-pre-wrap" data-wait-question>
          {renderQuestion(wait.question)}
        </div>
      )}
      {wait.relogin !== undefined ? (
        // Only a saved session ends a re-login wait. The server refuses a form answer with `login_required`.
        mayLogIn ? (
          <Button asChild data-relogin-link>
            <a href={loginViewPath(wait.relogin.connection)}>{t('relogin.logIn')}</a>
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">{t('relogin.notYours', { name: wait.relogin.connection })}</p>
        )
      ) : wait.mayAnswer ? (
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
  const listStatus = hidden ? undefined : run.data?.status;
  const steps = useRunList<StepView>('run-steps', runStepsPath(id), listStatus);
  const sections = useRunList<SectionView>('run-sections', runSectionsPath(id), listStatus);
  const [confirming, setConfirming] = useState(false);

  const cancel = useMutation({
    mutationFn: () => api.request<RunView>(runCancelPath(id), { method: 'POST', body: {} }),
    onSuccess: (next) => {
      queryClient.setQueryData(['run', id], next);
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
    },
    onSettled: () => setConfirming(false),
  });

  const answered = (next: RunView): void => {
    noticeRef.current = 'answered';
    setNotice('answered');
    queryClient.setQueryData(['run', id], next);
    void queryClient.invalidateQueries({ queryKey: ['runs'] });
  };
  // A 409 on an answer reloads the run and tells the person.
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
  // The steps answer `404` to a person who may only answer the wait. That person sees no steps and no Cancel button.
  const answererOnly = steps.isError && isNotFound(steps.error);
  const mayCancel = !steps.isPending && !answererOnly;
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
        {view.cancelReason !== undefined && (
          <>
            <dt className="text-muted-foreground">{t('run.cancelReason')}</dt>
            <dd data-cancel-reason={view.cancelReason}>{cancelReasonText(view.cancelReason)}</dd>
          </>
        )}
        {view.restrictedModels !== null && <RestrictedModels models={view.restrictedModels} />}
      </dl>
      {mayCancel && !isFinished(view.status) && (
        <Button type="button" variant="destructive" className="mt-4" disabled={cancel.isPending} onClick={() => setConfirming(true)}>
          {t('run.cancel')}
        </Button>
      )}
      {cancel.isError && <ErrorMessage error={cancel.error} />}
      {confirming && (
        <CancelDialog view={view} pending={cancel.isPending} onConfirm={() => cancel.mutate()} onClose={() => setConfirming(false)} />
      )}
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
          {view.lost?.includes('error.message') === true ? <p data-lost="error.message">{t('run.lostValue')}</p> : <ValueText value={view.error.message} label={t('run.error')} />}
        </section>
      )}
      {view.status === 'succeeded' && (
        <section aria-labelledby="run-result">
          <SectionTitle id="run-result">{t('run.result')}</SectionTitle>
          {view.lost?.includes('result') === true ? (
            <p data-lost="result">{t('run.lostValue')}</p>
          ) : view.result === undefined ? (
            <p>{t('run.noResult')}</p>
          ) : (
            <ValueText value={view.result} label={t('run.result')} />
          )}
        </section>
      )}
      <RunSections sections={sections} status={view.status} />
      {!answererOnly && <RunSteps steps={steps} />}
      <RunLogs id={view.id} status={view.status} />
    </>
  );
}
