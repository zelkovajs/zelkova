import { useQuery } from '@tanstack/react-query';

import { RUN_STATUSES } from '../api.js';
import type { InstanceView, RunStats, SystemInfo } from '../api.js';
import { LIST_REFRESH_MS, api } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle, StatusBadge } from '../components.js';
import type { BadgeVariant } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const STATE_VARIANTS: Record<InstanceView['state'], BadgeVariant> = { live: 'default', lost: 'destructive', stopped: 'outline' };

/**
 * `/admin/system`: the master key provider, the last migration, the run counts and each
 * instance, from `GET /v1/admin/system`. The page only reads. The navigation shows it to
 * each administrator. The run counts and the instances need `zelkova:runs-all`.
 */
export function SystemPage() {
  const system = useQuery({
    queryKey: ['admin-system'],
    queryFn: ({ signal }) => api.request<SystemInfo>('/v1/admin/system', { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
  if (system.isPending) return <Loading />;
  // A failed refresh keeps the last data, and shows the error above it.
  if (system.data === undefined) {
    return (
      <>
        <PageTitle>{t('system.title')}</PageTitle>
        <ErrorMessage error={system.error} />
      </>
    );
  }
  const { masterKeyProvider, lastMigration, stats } = system.data;
  return (
    <>
      <PageTitle>{t('system.title')}</PageTitle>
      {system.isError && <ErrorMessage error={system.error} />}
      <section aria-labelledby="system-store">
        <SectionTitle id="system-store">{t('system.store')}</SectionTitle>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t('system.masterKey')}</dt>
          <dd className="font-mono" data-master-key-provider={masterKeyProvider}>
            {masterKeyProvider}
          </dd>
          <dt className="text-muted-foreground">{t('system.lastMigration')}</dt>
          <dd data-last-migration={lastMigration?.id ?? ''}>
            {lastMigration === null ? (
              t('system.noMigration')
            ) : (
              <>
                <span className="font-mono">{lastMigration.id}</span>
                <span className="ml-2 text-xs text-muted-foreground">{formatTime(lastMigration.appliedAt)}</span>
              </>
            )}
          </dd>
        </dl>
      </section>
      {stats === null ? (
        <p className="mt-6 text-muted-foreground" data-no-stats>
          {t('system.noStats')}
        </p>
      ) : (
        <>
          <RunsSection stats={stats} />
          <InstancesSection instances={stats.instances} />
        </>
      )}
    </>
  );
}

/** The run counts by status and the age of the oldest queued run. */
function RunsSection({ stats }: { stats: RunStats }) {
  return (
    <section aria-labelledby="system-runs">
      <SectionTitle id="system-runs">{t('system.runs')}</SectionTitle>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {RUN_STATUSES.map((status) => (
          <div key={status} className="contents">
            <dt>
              <StatusBadge status={status} />
            </dt>
            <dd data-run-count={status}>{stats.byStatus[status]}</dd>
          </div>
        ))}
        <dt className="text-muted-foreground">{t('system.oldestQueued')}</dt>
        <dd data-oldest-queued>
          {stats.oldestQueuedSeconds === null ? t('system.noQueued') : t('system.seconds', { seconds: Math.round(stats.oldestQueuedSeconds) })}
        </dd>
      </dl>
    </section>
  );
}

/** Each row of the `instances` table, with its state and the health of its logger. */
function InstancesSection({ instances }: { instances: readonly InstanceView[] }) {
  return (
    <section aria-labelledby="system-instances">
      <SectionTitle id="system-instances">{t('system.instances')}</SectionTitle>
      {instances.length === 0 ? (
        <p className="text-muted-foreground">{t('system.noInstance')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              {(['id', 'host', 'version', 'startedAt', 'lastSeenAt', 'state', 'running', 'logger'] as const).map((column) => (
                <TableHead key={column}>{t(`system.column.${column}` as MessageKey)}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {instances.map((instance) => (
              <TableRow key={instance.id} data-instance={instance.id}>
                <TableCell className="font-mono">{instance.id}</TableCell>
                <TableCell>{instance.host}</TableCell>
                <TableCell className="font-mono">{instance.version}</TableCell>
                <TableCell>{formatTime(instance.startedAt)}</TableCell>
                <TableCell>{formatTime(instance.lastSeenAt)}</TableCell>
                <TableCell>
                  <Badge variant={STATE_VARIANTS[instance.state]} data-instance-state={instance.state}>
                    {t(`system.state.${instance.state}` as MessageKey)}
                  </Badge>
                </TableCell>
                <TableCell>{instance.running}</TableCell>
                <TableCell data-logger-status={instance.logger?.status ?? 'none'}>
                  <LoggerCell logger={instance.logger} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/** The logger health of an instance: its status, the buffered and dropped entries, and the last failed write. */
function LoggerCell({ logger }: { logger: InstanceView['logger'] }) {
  if (logger === null) return <span className="text-muted-foreground">{t('system.logger.none')}</span>;
  return (
    <>
      <Badge variant={logger.status === 'ok' ? 'secondary' : 'destructive'}>{t(`system.logger.${logger.status}` as MessageKey)}</Badge>
      <span className="ml-2 text-xs">{t('system.logger.detail', { buffered: logger.buffered, dropped: logger.droppedLast5m })}</span>
      {logger.lastWriteError !== null && (
        <div className="text-xs text-muted-foreground">
          {t('system.logger.lastError', { error: logger.lastWriteError.error })} {formatTime(logger.lastWriteError.at)}
        </div>
      )}
    </>
  );
}
