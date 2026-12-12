import type { IChangeEvent } from '@rjsf/core';
import type { RJSFSchema, UiSchema } from '@rjsf/utils';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import type { AdminAccount, AdminAccountPage } from '../../../../src/contracts/views.js';
import { ApiError } from '../api.js';
import type { Firing, FiringPage, Schedule, ScheduleInput, ScheduleList, StartableWorkflow } from '../api.js';
import { LIST_REFRESH_MS, accountsPath, api, schedulesPath } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import type { BadgeVariant } from '../components.js';
import { describeError, missingPermissions } from '../errors.js';
import { formatTime, formatTimeIn } from '../format.js';
import { ThemedForm } from '../form-theme.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { changesOf, draftOf, inputOf } from '../schedules.js';
import type { ScheduleDraft } from '../schedules.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { Textarea } from '../ui/textarea.js';
import { formValidator } from '../validator.js';

const SCHEDULES_KEY = ['admin-schedules'] as const;
const FIRINGS_KEY = ['admin-schedule-firings'] as const;
const ACCOUNTS_KEY = ['admin-schedule-accounts'] as const;
const WORKFLOWS_KEY = ['admin-schedule-workflows'] as const;

const OUTCOME_VARIANTS: Record<Firing['outcome'], BadgeVariant> = {
  started: 'default',
  'skipped-missed': 'outline',
  'skipped-overlap': 'outline',
  failed: 'destructive',
};

/** Each account of the instance for `runAs`: the service accounts first, then the people. */
async function allAccounts(signal: AbortSignal): Promise<AdminAccount[]> {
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

function accountLabel(account: AdminAccount): string {
  const detail = account.kind === 'service' ? account.serviceName : account.email;
  return detail === null ? account.displayName : `${account.displayName} (${detail})`;
}

function nameOf(accounts: readonly AdminAccount[] | undefined, id: string): string {
  const account = accounts?.find((item) => item.id === id);
  return account === undefined ? id : account.displayName;
}

/** The reason of a `409 conflict` after which the schedule must be read again. */
function reloadable(error: unknown): boolean {
  const reason = error instanceof ApiError && error.status === 409 ? error.details?.['reason'] : undefined;
  return reason === 'changed' || reason === 'firing_pending';
}

/**
 * The error of a save or an action. A `permission_denied` of `runAs` names the account,
 * not the permissions of the administrator. A `409` that asks for a new read has a reload button.
 */
function ScheduleError({
  error,
  workflow,
  accounts,
  onReload,
}: {
  error: unknown;
  workflow: string;
  accounts: readonly AdminAccount[] | undefined;
  onReload: () => void;
}) {
  if (error instanceof ApiError && error.status === 403 && error.details?.['field'] === 'runAs') {
    const account = nameOf(accounts, String(error.details['accountId'] ?? ''));
    const missing = missingPermissions(error);
    return (
      <ErrorAlert>
        <p data-schedule-error="permission_denied">
          {missing.length > 0
            ? t('schedules.runAsDenied', { account, workflow, missing: missing.join(', ') })
            : t('schedules.runAsDeniedNoName', { account, workflow })}
        </p>
      </ErrorAlert>
    );
  }
  if (!reloadable(error)) return <ErrorMessage error={error} />;
  return (
    <ErrorAlert>
      <p data-schedule-error="conflict">{describeError(error)}</p>
      <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onReload}>
        {t('schedules.reload')}
      </Button>
    </ErrorAlert>
  );
}

/** A select of the account for `runAs`. Without the list of accounts, a text input takes the account ID. */
function RunAsField({ value, accounts, onChange }: { value: string; accounts: readonly AdminAccount[] | undefined; onChange: (id: string) => void }) {
  if (accounts === undefined) {
    return <Input id="schedule-run-as" required value={value} onChange={(event) => onChange(event.target.value)} autoComplete="off" />;
  }
  const option = (account: AdminAccount): ReactNode => (
    <NativeSelectOption key={account.id} value={account.id}>
      {account.status === 'active'
        ? accountLabel(account)
        : t('schedules.accountInactive', { name: accountLabel(account), status: t(`people.accountStatus.${account.status}` as MessageKey) })}
    </NativeSelectOption>
  );
  const known = value === '' || accounts.some((account) => account.id === value);
  return (
    <NativeSelect id="schedule-run-as" required value={value} onChange={(event) => onChange(event.target.value)}>
      <NativeSelectOption value="">{t('schedules.runAsChoose')}</NativeSelectOption>
      {!known && <NativeSelectOption value={value}>{value}</NativeSelectOption>}
      <NativeSelectOptGroup label={t('schedules.runAsService')}>{accounts.filter((a) => a.kind === 'service').map(option)}</NativeSelectOptGroup>
      <NativeSelectOptGroup label={t('schedules.runAsPeople')}>{accounts.filter((a) => a.kind === 'person').map(option)}</NativeSelectOptGroup>
    </NativeSelect>
  );
}

/**
 * The form that creates a schedule, or changes `schedule`. The workflow input is a form
 * from the input schema, as on the workflow page. A name that no workflow has gets JSON
 * text, and the server refuses the save with `invalid_input`.
 */
function ScheduleForm({
  schedule,
  workflows,
  accounts,
  onDone,
}: {
  schedule?: Schedule;
  workflows: readonly StartableWorkflow[];
  accounts: readonly AdminAccount[] | undefined;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [base, setBase] = useState(schedule);
  const [draft, setDraft] = useState<ScheduleDraft>(() => draftOf(schedule));
  // A lost input (#683) starts as an empty form, so the administrator enters it again.
  const known = schedule?.lost === undefined ? schedule : undefined;
  const [input, setInput] = useState<unknown>(known?.input);
  const [inputText, setInputText] = useState(() => (known === undefined ? '{}' : JSON.stringify(known.input, null, 2)));
  const [jsonError, setJsonError] = useState(false);
  const workflow = workflows.find((item) => item.name === draft.workflow.trim());
  const update = (changes: Partial<ScheduleDraft>): void => setDraft((current) => ({ ...current, ...changes }));

  const save = useMutation({
    mutationFn: (body: ScheduleInput) => {
      if (base === undefined) return api.request<Schedule>(schedulesPath(), { method: 'POST', body });
      return api.request<Schedule>(schedulesPath(base.id), { method: 'PATCH', body: changesOf(base, body) });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: SCHEDULES_KEY });
      onDone();
    },
  });

  // A 409 of a PATCH asks for a new read: the form takes the values of the schedule again.
  const reload = async (): Promise<void> => {
    if (base === undefined) return;
    const fresh = await queryClient.fetchQuery({ queryKey: [...SCHEDULES_KEY, base.id], queryFn: () => api.request<Schedule>(schedulesPath(base.id)), staleTime: 0 });
    setBase(fresh);
    setDraft(draftOf(fresh));
    setInput(fresh.lost === undefined ? fresh.input : undefined);
    setInputText(fresh.lost === undefined ? JSON.stringify(fresh.input, null, 2) : '{}');
    save.reset();
    await queryClient.invalidateQueries({ queryKey: SCHEDULES_KEY });
  };

  const submit = (value: unknown): void => {
    if (save.isPending) return;
    save.mutate(inputOf(draft, value));
  };

  const submitJson = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    let value: unknown;
    try {
      value = JSON.parse(inputText);
    } catch {
      setJsonError(true);
      return;
    }
    setJsonError(false);
    submit(value);
  };

  const pending = save.isPending;
  const buttons = (
    <div className="flex gap-2">
      <Button type="submit" disabled={pending}>
        {pending ? t('schedules.savePending') : base === undefined ? t('schedules.create') : t('schedules.save')}
      </Button>
      {base !== undefined && (
        <Button type="button" variant="outline" onClick={onDone}>
          {t('schedules.cancel')}
        </Button>
      )}
    </div>
  );
  const uiSchema: UiSchema = { 'ui:title': t('schedules.input') };
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];

  return (
    <div className="grid max-w-xl gap-4">
      <div className="grid gap-1">
        <Label htmlFor="schedule-name">{t('schedules.name')}</Label>
        <Input id="schedule-name" value={draft.name} onChange={(event) => update({ name: event.target.value })} autoComplete="off" />
        <p className="text-sm text-muted-foreground">{t('schedules.nameHelp')}</p>
      </div>
      <div className="grid gap-1">
        <Label htmlFor="schedule-workflow">{t('schedules.workflow')}</Label>
        <Input
          id="schedule-workflow"
          list="schedule-workflows"
          value={draft.workflow}
          onChange={(event) => {
            // The input of a different workflow does not stay.
            if (event.target.value.trim() !== draft.workflow.trim()) setInput(undefined);
            update({ workflow: event.target.value });
          }}
          autoComplete="off"
        />
        <datalist id="schedule-workflows">
          {workflows.map((item) => (
            <option key={item.name} value={item.name} />
          ))}
        </datalist>
        <p className="text-sm text-muted-foreground">{t('schedules.workflowHelp')}</p>
      </div>
      <div className="grid gap-1">
        <Label htmlFor="schedule-repeat">{t('schedules.when')}</Label>
        <NativeSelect id="schedule-repeat" value={draft.repeat ? 'cron' : 'at'} onChange={(event) => update({ repeat: event.target.value === 'cron' })}>
          <NativeSelectOption value="cron">{t('schedules.when.cron')}</NativeSelectOption>
          <NativeSelectOption value="at">{t('schedules.when.at')}</NativeSelectOption>
        </NativeSelect>
      </div>
      {draft.repeat ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-1">
            <Label htmlFor="schedule-cron">{t('schedules.cron')}</Label>
            <Input id="schedule-cron" className="font-mono" value={draft.cron} onChange={(event) => update({ cron: event.target.value })} autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="schedule-timezone">{t('schedules.timezone')}</Label>
            <Input
              id="schedule-timezone"
              list="schedule-timezones"
              value={draft.timezone}
              onChange={(event) => update({ timezone: event.target.value })}
              autoComplete="off"
            />
            <datalist id="schedule-timezones">
              {zones.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </div>
          <p className="text-sm text-muted-foreground sm:col-span-2">{t('schedules.cronHelp')}</p>
        </div>
      ) : (
        <div className="grid gap-1">
          <Label htmlFor="schedule-at">{t('schedules.at')}</Label>
          <Input id="schedule-at" type="datetime-local" value={draft.at} onChange={(event) => update({ at: event.target.value })} />
          <p className="text-sm text-muted-foreground">{t('schedules.atHelp', { zone })}</p>
        </div>
      )}
      <div className="grid gap-1">
        <Label htmlFor="schedule-run-as">{t('schedules.runAs')}</Label>
        <RunAsField value={draft.runAs} accounts={accounts} onChange={(runAs) => update({ runAs })} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1">
          <Label htmlFor="schedule-missed">{t('schedules.missed')}</Label>
          <NativeSelect id="schedule-missed" value={draft.missed} onChange={(event) => update({ missed: event.target.value as ScheduleDraft['missed'] })}>
            <NativeSelectOption value="skip">{t('schedules.missed.skip')}</NativeSelectOption>
            <NativeSelectOption value="catch-up">{t('schedules.missed.catch-up')}</NativeSelectOption>
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="schedule-overlap">{t('schedules.overlap')}</Label>
          <NativeSelect id="schedule-overlap" value={draft.overlap} onChange={(event) => update({ overlap: event.target.value as ScheduleDraft['overlap'] })}>
            <NativeSelectOption value="skip">{t('schedules.overlap.skip')}</NativeSelectOption>
            <NativeSelectOption value="queue">{t('schedules.overlap.queue')}</NativeSelectOption>
            <NativeSelectOption value="parallel">{t('schedules.overlap.parallel')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="schedule-enabled" checked={draft.enabled} onCheckedChange={(checked) => update({ enabled: checked === true })} />
        <Label htmlFor="schedule-enabled">{t('schedules.enabled')}</Label>
      </div>
      {base?.lost !== undefined && (
        <p className="text-sm text-destructive" data-lost="input">
          {t('schedules.inputLost')}
        </p>
      )}
      {workflow !== undefined ? (
        // The key gives a new form for each workflow. A change of the workflow also clears the input.
        <ThemedForm
          key={workflow.name}
          schema={workflow.inputSchema as RJSFSchema}
          uiSchema={uiSchema}
          validator={formValidator}
          formData={input}
          onChange={(event) => setInput(event.formData)}
          onSubmit={({ formData }: IChangeEvent) => submit(formData ?? {})}
          showErrorList={false}
          noHtml5Validate
        >
          {buttons}
        </ThemedForm>
      ) : (
        <form className="grid gap-4" onSubmit={submitJson}>
          <div className="grid gap-1">
            <Label htmlFor="schedule-input">{t('schedules.inputJson')}</Label>
            <Textarea id="schedule-input" className="font-mono" value={inputText} onChange={(event) => setInputText(event.target.value)} />
            {jsonError && <p className="text-sm text-destructive">{t('schedules.inputJsonInvalid')}</p>}
          </div>
          {buttons}
        </form>
      )}
      {save.isError && <ScheduleError error={save.error} workflow={draft.workflow} accounts={accounts} onReload={() => void reload()} />}
    </div>
  );
}

/** The timetable of a schedule in its time zone. */
function timetable(schedule: Schedule): string {
  const when = schedule.when;
  if ('cron' in when) return t('schedules.cronIn', { cron: when.cron, zone: when.timezone ?? 'UTC' });
  return t('schedules.onceAt', { time: formatTime(when.at) ?? when.at });
}

/** The next due time, in the time zone of a cron schedule, or in the time zone of the browser. */
function nextDue(schedule: Schedule): string {
  if (schedule.nextDueAt === null) return t('schedules.noNextDue');
  const when = schedule.when;
  if ('cron' in when) {
    const zone = when.timezone ?? 'UTC';
    return `${formatTimeIn(schedule.nextDueAt, zone)} (${zone})`;
  }
  return formatTime(schedule.nextDueAt) ?? schedule.nextDueAt;
}

/** The latest firings of a schedule, newest first, with the outcome, the run and the error code. */
function Firings({ schedule, onClose }: { schedule: Schedule; onClose: () => void }) {
  const firings = useInfiniteQuery({
    queryKey: [...FIRINGS_KEY, schedule.id],
    queryFn: ({ pageParam, signal }) => {
      const query = pageParam === undefined ? '' : `?${new URLSearchParams({ cursor: pageParam }).toString()}`;
      return api.request<FiringPage>(`${schedulesPath(schedule.id, 'firings')}${query}`, { signal });
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  let body: ReactNode;
  if (firings.isPending) body = <Loading />;
  else if (firings.isError) body = <ErrorMessage error={firings.error} />;
  else {
    const items = firings.data.pages.flatMap((page) => page.items);
    body =
      items.length === 0 ? (
        <p className="text-muted-foreground">{t('schedules.firingsNone')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('schedules.firing.dueAt')}</TableHead>
              <TableHead scope="col">{t('schedules.firing.outcome')}</TableHead>
              <TableHead scope="col">{t('schedules.firing.run')}</TableHead>
              <TableHead scope="col">{t('schedules.firing.error')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((firing) => (
              <TableRow key={firing.dueAt} data-firing-outcome={firing.outcome}>
                <TableCell>{formatTime(firing.dueAt)}</TableCell>
                <TableCell>
                  <Badge variant={OUTCOME_VARIANTS[firing.outcome]}>{t(`schedules.outcome.${firing.outcome}` as MessageKey)}</Badge>
                </TableCell>
                <TableCell>
                  {firing.runId === null ? (
                    t('schedules.none')
                  ) : (
                    <Link to="/runs/$id" params={{ id: firing.runId }} className="font-mono underline-offset-4 hover:underline">
                      {firing.runId}
                    </Link>
                  )}
                </TableCell>
                <TableCell className="font-mono">{firing.errorCode ?? t('schedules.none')}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      );
  }
  return (
    <section aria-labelledby="schedule-firings">
      <SectionTitle id="schedule-firings">{t('schedules.firingsTitle', { name: schedule.name })}</SectionTitle>
      {body}
      <div className="flex gap-2">
        {firings.hasNextPage && (
          <Button type="button" variant="outline" onClick={() => void firings.fetchNextPage()} disabled={firings.isFetchingNextPage}>
            {t('schedules.more')}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          {t('schedules.hideFirings')}
        </Button>
      </div>
    </section>
  );
}

/** The confirmation of a delete. It names the schedule. */
function DeleteDialog({ schedule, pending, onConfirm, onClose }: { schedule: Schedule; pending: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog aria-labelledby="delete-schedule-title" aria-describedby="delete-schedule-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="delete-schedule-title" className="break-all">
          {t('schedules.deleteTitle', { name: schedule.name })}
        </DialogTitle>
        <DialogDescription id="delete-schedule-text">{t('schedules.deleteText', { name: schedule.name })}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('schedules.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {t('schedules.deleteConfirm', { name: schedule.name })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * `/admin/schedules`: the schedules of the instance, a form to create and change one,
 * pause and resume, delete, "Fire now" and the latest firings. The navigation shows the
 * page only to a caller with `zelkova:schedules`. The API checks each permission.
 */
export function SchedulesPage() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<Schedule | null>(null);
  // A new key gives an empty create form after each create.
  const [formKey, setFormKey] = useState(0);
  const [shown, setShown] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const [fired, setFired] = useState<{ name: string; firing: Firing } | null>(null);
  const [actionError, setActionError] = useState<{ error: unknown; workflow: string } | null>(null);

  const schedules = useQuery({
    queryKey: SCHEDULES_KEY,
    queryFn: async ({ signal }) => (await api.request<ScheduleList>(schedulesPath(), { signal })).items,
    refetchInterval: LIST_REFRESH_MS,
  });
  // The page reads the workflows and the accounts after the schedules, so a member who
  // opens the page sees one message, with zelkova:schedules.
  // The list holds each workflow, also a workflow that the administrator may not start.
  const workflows = useQuery({
    queryKey: WORKFLOWS_KEY,
    queryFn: async ({ signal }) => (await api.request<{ items: StartableWorkflow[] }>(schedulesPath('workflows'), { signal })).items,
    enabled: schedules.isSuccess,
  });
  const accounts = useQuery({ queryKey: ACCOUNTS_KEY, queryFn: ({ signal }) => allAccounts(signal), enabled: schedules.isSuccess });

  const changed = async (): Promise<void> => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: SCHEDULES_KEY }), queryClient.invalidateQueries({ queryKey: FIRINGS_KEY })]);
  };

  const toggle = useMutation({
    mutationFn: ({ schedule, enabled }: { schedule: Schedule; enabled: boolean }) =>
      api.request<Schedule>(schedulesPath(schedule.id), { method: 'PATCH', body: { enabled } }),
    onMutate: () => setActionError(null),
    onSuccess: changed,
    onError: (error, { schedule }) => setActionError({ error, workflow: schedule.workflow }),
  });
  const fire = useMutation({
    mutationFn: (schedule: Schedule) => api.request<Firing>(schedulesPath(schedule.id, 'fire'), { method: 'POST', body: {} }),
    onMutate: () => {
      setActionError(null);
      setFired(null);
    },
    onSuccess: (firing, schedule) => {
      setFired({ name: schedule.name, firing });
      setShown(schedule.id);
      return changed();
    },
    onError: (error, schedule) => setActionError({ error, workflow: schedule.workflow }),
  });
  const remove = useMutation({
    mutationFn: (schedule: Schedule) => api.request<null>(schedulesPath(schedule.id), { method: 'DELETE' }),
    onMutate: () => setActionError(null),
    onSuccess: (_result, schedule) => {
      setDeleting(null);
      if (shown === schedule.id) setShown(null);
      if (editing?.id === schedule.id) setEditing(null);
      return changed();
    },
    onError: (error, schedule) => {
      setDeleting(null);
      setActionError({ error, workflow: schedule.workflow });
    },
  });

  if (schedules.isPending) return <Loading />;
  if (schedules.isError) {
    return (
      <>
        <PageTitle>{t('schedules.title')}</PageTitle>
        <ErrorMessage error={schedules.error} />
      </>
    );
  }

  const items = schedules.data;
  const accountList = accounts.data;
  const busy = toggle.isPending || fire.isPending || remove.isPending;
  const shownSchedule = items.find((item) => item.id === shown);

  return (
    <>
      <PageTitle>{t('schedules.title')}</PageTitle>
      {actionError !== null && (
        <ScheduleError
          error={actionError.error}
          workflow={actionError.workflow}
          accounts={accountList}
          onReload={() => {
            setActionError(null);
            void changed();
          }}
        />
      )}
      {fired !== null && (
        <div role="status" className="my-4 rounded-md border p-3 text-sm" data-fire-outcome={fired.firing.outcome}>
          {fired.firing.runId !== null ? (
            <>
              {t('schedules.fired', { name: fired.name })}{' '}
              <Link to="/runs/$id" params={{ id: fired.firing.runId }} className="font-mono underline underline-offset-4">
                {fired.firing.runId}
              </Link>
            </>
          ) : (
            t('schedules.fireFailed', { name: fired.name, code: fired.firing.errorCode ?? t('schedules.none') })
          )}
        </div>
      )}

      <section aria-labelledby="schedule-form">
        <SectionTitle id="schedule-form">{editing === null ? t('schedules.createTitle') : t('schedules.editTitle', { name: editing.name })}</SectionTitle>
        {workflows.isError && <ErrorMessage error={workflows.error} />}
        {accounts.isError && (
          <>
            <p className="text-sm text-muted-foreground">{t('schedules.accountsFailed')}</p>
            <ErrorMessage error={accounts.error} />
          </>
        )}
        {(workflows.isPending || accounts.isPending) ? (
          <Loading />
        ) : (
          <ScheduleForm
            key={editing === null ? `new-${formKey}` : editing.id}
            schedule={editing ?? undefined}
            workflows={workflows.data ?? []}
            accounts={accountList}
            onDone={() => {
              setEditing(null);
              setFormKey((key) => key + 1);
            }}
          />
        )}
      </section>

      <section aria-labelledby="schedule-list">
        <SectionTitle id="schedule-list">{t('schedules.list')}</SectionTitle>
        {items.length === 0 ? (
          <p className="text-muted-foreground">{t('schedules.noSchedules')}</p>
        ) : (
          <Table className="mb-4">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('schedules.column.name')}</TableHead>
                <TableHead scope="col">{t('schedules.column.workflow')}</TableHead>
                <TableHead scope="col">{t('schedules.column.when')}</TableHead>
                <TableHead scope="col">{t('schedules.column.runAs')}</TableHead>
                <TableHead scope="col">{t('schedules.column.nextDue')}</TableHead>
                <TableHead scope="col">{t('schedules.column.status')}</TableHead>
                <TableHead scope="col">{t('schedules.column.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((schedule) => (
                <TableRow key={schedule.id} data-schedule-id={schedule.id}>
                  <TableCell className="font-medium">
                    {schedule.name}
                    {schedule.managedBy !== null && (
                      <p className="mt-1 text-xs font-normal text-muted-foreground" data-managed-by={schedule.managedBy}>
                        {t(`schedules.managedBy.${schedule.managedBy}` as MessageKey)}
                      </p>
                    )}
                    {schedule.lost !== undefined && (
                      <p className="mt-1 text-xs font-normal text-destructive" data-lost="input">
                        {t('schedules.inputLost')}
                      </p>
                    )}
                  </TableCell>
                  <TableCell>{schedule.workflow}</TableCell>
                  <TableCell className="font-mono text-xs">{timetable(schedule)}</TableCell>
                  <TableCell>{nameOf(accountList, schedule.runAs)}</TableCell>
                  <TableCell data-next-due={schedule.nextDueAt ?? ''}>{nextDue(schedule)}</TableCell>
                  <TableCell className="whitespace-normal">
                    <Badge variant={schedule.enabled ? 'secondary' : 'outline'} data-schedule-status={schedule.enabled ? 'enabled' : 'paused'}>
                      {schedule.enabled ? t('schedules.status.enabled') : t('schedules.status.paused')}
                    </Badge>
                    {schedule.pausedReason !== null && (
                      <p className="mt-1 text-xs text-muted-foreground" data-paused-reason={schedule.pausedReason}>
                        {schedule.managedBy !== null
                          ? t('schedules.pausedReason.managed')
                          : t(`schedules.pausedReason.${schedule.pausedReason}` as MessageKey)}
                      </p>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      {schedule.managedBy === null && (
                        <>
                          <Button type="button" size="sm" variant="outline" aria-label={t('schedules.editLabel', { name: schedule.name })} onClick={() => setEditing(schedule)}>
                            {t('schedules.edit')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={t(schedule.enabled ? 'schedules.pauseLabel' : 'schedules.resumeLabel', { name: schedule.name })}
                            onClick={() => toggle.mutate({ schedule, enabled: !schedule.enabled })}
                          >
                            {schedule.enabled ? t('schedules.pause') : t('schedules.resume')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={t('schedules.fireLabel', { name: schedule.name })}
                            onClick={() => fire.mutate(schedule)}
                          >
                            {t('schedules.fire')}
                          </Button>
                        </>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-label={t('schedules.firingsLabel', { name: schedule.name })}
                        onClick={() => setShown(schedule.id)}
                      >
                        {t('schedules.firings')}
                      </Button>
                      {schedule.managedBy === null && (
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          aria-label={t('schedules.deleteLabel', { name: schedule.name })}
                          onClick={() => setDeleting(schedule)}
                        >
                          {t('schedules.delete')}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      {shownSchedule !== undefined && <Firings key={shownSchedule.id} schedule={shownSchedule} onClose={() => setShown(null)} />}
      {deleting !== null && (
        <DeleteDialog schedule={deleting} pending={remove.isPending} onConfirm={() => remove.mutate(deleting)} onClose={() => setDeleting(null)} />
      )}
    </>
  );
}
