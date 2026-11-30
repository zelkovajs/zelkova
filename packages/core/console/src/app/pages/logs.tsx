import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { LOG_KINDS } from '../api.js';
import type { LogKind, LogPage, LogView } from '../api.js';
import { LIST_REFRESH_MS, api, logsPath } from '../client.js';
import type { LogFilters } from '../client.js';
import { ErrorMessage, Loading, PageTitle, ValueText } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const PAGE_SIZE = 50;

/** The value of a `datetime-local` field, in the time zone of the browser, as an ISO 8601 time. */
function isoTime(value: string): string | undefined {
  if (value === '') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The safe fields and the data of an entry, for the Details column. Each value shows as text. */
function detailsOf(entry: LogView): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  if (entry.requestId !== undefined) details['requestId'] = entry.requestId;
  if (entry.durationMs !== undefined) details['durationMs'] = entry.durationMs;
  if (entry.usage !== undefined) details['usage'] = entry.usage;
  if (entry.meta !== undefined) details['meta'] = entry.meta;
  if (entry.data !== undefined) details['data'] = entry.data;
  return Object.keys(details).length > 0 ? details : undefined;
}

function LogTable({ entries }: { entries: readonly LogView[] }) {
  return (
    <Table className="mb-4">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('logs.column.time')}</TableHead>
          <TableHead scope="col">{t('logs.column.kind')}</TableHead>
          <TableHead scope="col">{t('logs.column.outcome')}</TableHead>
          <TableHead scope="col">{t('logs.column.account')}</TableHead>
          <TableHead scope="col">{t('logs.column.run')}</TableHead>
          <TableHead scope="col">{t('logs.column.name')}</TableHead>
          <TableHead scope="col">{t('logs.column.details')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => {
          const details = detailsOf(entry);
          return (
            <TableRow key={entry.id} data-log-id={entry.id}>
              <TableCell className="whitespace-nowrap">{formatTime(entry.at)}</TableCell>
              <TableCell className="font-mono">{entry.kind}</TableCell>
              <TableCell>
                <Badge variant={entry.outcome === 'error' ? 'destructive' : 'outline'}>
                  {entry.errorCode !== undefined ? `${entry.outcome}: ${entry.errorCode}` : entry.outcome}
                </Badge>
              </TableCell>
              <TableCell className="font-mono text-xs">{entry.accountId ?? ''}</TableCell>
              <TableCell className="font-mono text-xs">
                {entry.runId !== undefined && (
                  <Link to="/runs/$id" params={{ id: entry.runId }} className="underline-offset-4 hover:underline">
                    {entry.runId}
                  </Link>
                )}
              </TableCell>
              <TableCell>{entry.name ?? ''}</TableCell>
              <TableCell className="max-w-md">
                {details !== undefined && (
                  <details>
                    <summary className="cursor-pointer text-sm">{t('logs.show')}</summary>
                    <ValueText value={details} label={t('logs.details', { id: entry.id })} />
                  </details>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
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
    queryFn: ({ pageParam, signal }) => api.request<LogPage>(logsPath(filters, PAGE_SIZE, pageParam), { signal }),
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
    setFilters({
      ...(kind !== undefined ? { kind: kind as LogKind } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(run !== undefined ? { run } : {}),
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
