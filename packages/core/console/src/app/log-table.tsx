import { Link } from '@tanstack/react-router';

import type { LogView } from './api.js';
import { ValueText } from './components.js';
import { formatTime } from './format.js';
import { t } from './messages.js';
import { Badge } from './ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table.js';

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

/**
 * The table of log entries of the Logs page and the Run detail page. Without `showRun`,
 * the table has no Run column, because each entry is of the run that the page shows.
 */
export function LogTable({ entries, showRun = true }: { entries: readonly LogView[]; showRun?: boolean }) {
  return (
    <Table className="mb-4">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('logs.column.time')}</TableHead>
          <TableHead scope="col">{t('logs.column.kind')}</TableHead>
          <TableHead scope="col">{t('logs.column.outcome')}</TableHead>
          <TableHead scope="col">{t('logs.column.account')}</TableHead>
          {showRun && <TableHead scope="col">{t('logs.column.run')}</TableHead>}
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
              {showRun && (
                <TableCell className="font-mono text-xs">
                  {entry.runId !== undefined && (
                    <Link to="/runs/$id" params={{ id: entry.runId }} className="underline-offset-4 hover:underline">
                      {entry.runId}
                    </Link>
                  )}
                </TableCell>
              )}
              <TableCell>
                {entry.name ?? ''}
                {typeof entry.meta?.['servedBy'] === 'string' && (
                  <span className="block text-xs text-muted-foreground">{t('logs.servedBy', { model: entry.meta['servedBy'] })}</span>
                )}
              </TableCell>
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
