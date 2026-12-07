import { useQuery } from '@tanstack/react-query';

import type { ConnectionList } from '../api.js';
import { LIST_REFRESH_MS, api } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const CONNECTIONS_KEY = ['admin-connections'] as const;

type Status = ConnectionList['items'][number]['status'];

/** The status cell of a connection or a model. */
function StatusCell({ status }: { status: Status }) {
  return (
    <TableCell>
      <Badge variant={status === 'available' ? 'secondary' : 'destructive'} data-connection-status={status}>
        {t(`adapters.connection.status.${status}` as MessageKey)}
      </Badge>
    </TableCell>
  );
}

/** The last error cell of a connection or a model. */
function LastErrorCell({ code, at }: { code: string | null; at: string | null }) {
  return (
    <TableCell>
      {code === null ? (
        <span className="text-muted-foreground">{t('adapters.connection.noError')}</span>
      ) : (
        <>
          <span className="font-mono">{code}</span>
          <span className="ml-2 text-xs text-muted-foreground">{formatTime(at)}</span>
        </>
      )}
    </TableCell>
  );
}

/**
 * `/admin/adapters`: the state of each data and storage adapter and each model of the
 * application, from `GET /v1/admin/connections`. Each list has its own section. The
 * navigation shows the page only to a caller with `zelkova:adapters`. The API checks the
 * permission, and a `403` names the missing permission.
 */
export function AdaptersPage() {
  const connections = useQuery({
    queryKey: CONNECTIONS_KEY,
    queryFn: async ({ signal }) => api.request<ConnectionList>('/v1/admin/connections', { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
  if (connections.isPending) return <Loading />;
  if (connections.isError) {
    return (
      <>
        <PageTitle>{t('adapters.title')}</PageTitle>
        <ErrorMessage error={connections.error} />
      </>
    );
  }
  const { items: adapters, models: registered } = connections.data;
  const items = adapters.length === 0 ? <p className="text-muted-foreground">{t('adapters.connectionsNone')}</p> : (
    <Table className="mb-4">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('adapters.connection.column.adapter')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.kind')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.secret')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.status')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.lastError')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {adapters.map((connection) => (
          <TableRow key={connection.adapter} data-connection={connection.adapter}>
            <TableCell className="font-medium">{connection.adapter}</TableCell>
            <TableCell>{connection.kind}</TableCell>
            <TableCell className="font-mono text-xs">
              {connection.secret ?? <span className="font-sans text-muted-foreground">{t('adapters.connection.noSecret')}</span>}
            </TableCell>
            <StatusCell status={connection.status} />
            <LastErrorCell code={connection.lastErrorCode} at={connection.lastErrorAt} />
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  const models = registered.length === 0 ? <p className="text-muted-foreground">{t('adapters.modelsNone')}</p> : (
    <Table className="mb-4">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('adapters.model.column.name')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.kind')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.status')}</TableHead>
          <TableHead scope="col">{t('adapters.connection.column.lastError')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {registered.map((model) => (
          <TableRow key={model.name} data-model={model.name}>
            <TableCell className="font-medium">{model.name}</TableCell>
            <TableCell>{model.kind}</TableCell>
            <StatusCell status={model.status} />
            <LastErrorCell code={model.lastErrorCode} at={model.lastErrorAt} />
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  return (
    <>
      <PageTitle>{t('adapters.title')}</PageTitle>
      <section aria-labelledby="adapters-connections">
        <SectionTitle id="adapters-connections">{t('adapters.connections')}</SectionTitle>
        {items}
      </section>
      <section aria-labelledby="adapters-models">
        <SectionTitle id="adapters-models">{t('adapters.models')}</SectionTitle>
        {models}
      </section>
    </>
  );
}
