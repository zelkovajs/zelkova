import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { LOG_KINDS } from '../api.js';
import type { LogKind, LogPage } from '../api.js';
import { LIST_PAGE_SIZE, LIST_REFRESH_MS, api, logsPath } from '../client.js';
import type { LogFilters } from '../client.js';
import { ErrorMessage, Loading, PageTitle } from '../components.js';
import { LogTable } from '../log-table.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';

/** The value of a `datetime-local` field, in the time zone of the browser, as an ISO 8601 time. */
function isoTime(value: string): string | undefined {
  if (value === '') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * `/admin/logs`: the log entries of the instance, newest first, with the filters of
 * `GET /v1/admin/logs`. The navigation shows the page only to a caller with
 * `zelkova:logs`. The API checks the permission, and a `403` names it.
 */
export function LogsPage() {
  const [filters, setFilters] = useState<LogFilters>({});
  const logs = useInfiniteQuery({
    queryKey: ['logs', filters],
    queryFn: ({ pageParam, signal }) => api.request<LogPage>(logsPath(filters, LIST_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  const items = logs.data?.pages.flatMap((page) => page.items) ?? [];

  const apply = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string): string | undefined => {
      const value = form.get(name);
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    };
    const kind = text('kind');
    const since = isoTime(text('since') ?? '');
    const until = isoTime(text('until') ?? '');
    const account = text('account');
    const run = text('run');
    const workflow = text('workflow');
    setFilters({
      ...(kind !== undefined ? { kind: kind as LogKind } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(run !== undefined ? { run } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
    });
  };

  return (
    <>
      <PageTitle>{t('logs.title')}</PageTitle>
      <form
        aria-label={t('logs.filters')}
        className="mb-4 grid gap-3 sm:grid-cols-3"
        onSubmit={apply}
        onReset={() => setFilters({})}
      >
        <div className="grid gap-1">
          <Label htmlFor="logs-kind">{t('logs.kind')}</Label>
          <NativeSelect id="logs-kind" name="kind" defaultValue="">
            <NativeSelectOption value="">{t('logs.kindAll')}</NativeSelectOption>
            {LOG_KINDS.map((kind) => (
              <NativeSelectOption key={kind} value={kind}>
                {kind}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="logs-account">{t('logs.account')}</Label>
          <Input id="logs-account" name="account" placeholder="acc_…" autoComplete="off" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="logs-run">{t('logs.run')}</Label>
          <Input id="logs-run" name="run" placeholder="run_…" autoComplete="off" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="logs-workflow">{t('logs.workflow')}</Label>
          <Input id="logs-workflow" name="workflow" placeholder="monthly-sales-report" autoComplete="off" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="logs-since">{t('logs.since')}</Label>
          <Input id="logs-since" name="since" type="datetime-local" step="1" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="logs-until">{t('logs.until')}</Label>
          <Input id="logs-until" name="until" type="datetime-local" step="1" />
        </div>
        <div className="flex items-end gap-2">
          <Button type="submit">{t('logs.apply')}</Button>
          <Button type="reset" variant="outline">
            {t('logs.clear')}
          </Button>
        </div>
      </form>
      {logs.isPending ? (
        <Loading />
      ) : logs.isError ? (
        <ErrorMessage error={logs.error} />
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">{t('logs.none')}</p>
      ) : (
        <LogTable entries={items} />
      )}
      {logs.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void logs.fetchNextPage()} disabled={logs.isFetchingNextPage}>
          {t('logs.more')}
        </Button>
      )}
    </>
  );
}
