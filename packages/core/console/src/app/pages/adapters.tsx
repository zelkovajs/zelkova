import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { MODELS_PERMISSION } from '../api.js';
import type { ConnectionList } from '../api.js';
import { LIST_REFRESH_MS, api, browserConnectionsQuery, meQuery } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const CONNECTIONS_KEY = ['admin-connections'] as const;

type Status = ConnectionList['items'][number]['status'];

/** The status cell of a connection. */
function StatusCell({ status }: { status: Status }) {
  return (
    <TableCell>
      <Badge variant={status === 'available' ? 'secondary' : 'destructive'} data-connection-status={status}>
        {t(`adapters.connection.status.${status}` as MessageKey)}
      </Badge>
    </TableCell>
  );
}

/** The last error cell of a connection. */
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

/** The link of a browser adapter to the page of its browser connection. */
function BrowserLink({ name }: { name: string | undefined }) {
  if (name === undefined) return null;
  return (
    <Link to="/connections/$name" params={{ name }} className="ml-2 text-xs font-normal underline underline-offset-4">
      {t('adapters.connection.browserLink', { name })}
    </Link>
  );
}

/**
 * `/admin/adapters`: the state of each data and storage adapter of the application, from
 * `GET /v1/admin/connections`. The Models section only links to the Models page, and
 * shows the link only to a caller with `zelkova:models`. The navigation shows the page
 * only to a caller with `zelkova:adapters`. The API checks the permission, and a `403`
 * names the missing permission.
 */
export function AdaptersPage() {
  const permissions = useQuery(meQuery).data?.access.permissions ?? [];
  const connections = useQuery({
    queryKey: CONNECTIONS_KEY,
    queryFn: async ({ signal }) => api.request<ConnectionList>('/v1/admin/connections', { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
  // The browser connection of each browser adapter, by adapter name. An application with no browser module answers 404.
  const browserConnections = new Map((useQuery(browserConnectionsQuery).data ?? []).map((item) => [item.adapter, item.name]));
  if (connections.isPending) return <Loading />;
  // A failed refresh keeps the last list, and shows the error above it.
  if (connections.data === undefined) {
    return (
      <>
        <PageTitle>{t('adapters.title')}</PageTitle>
        <ErrorMessage error={connections.error} />
      </>
    );
  }
  const { items: adapters } = connections.data;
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
            <TableCell className="font-medium">
              {connection.adapter}
              <BrowserLink name={browserConnections.get(connection.adapter)} />
            </TableCell>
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
  return (
    <>
      <PageTitle>{t('adapters.title')}</PageTitle>
      {connections.isError && <ErrorMessage error={connections.error} />}
      <section aria-labelledby="adapters-connections">
        <SectionTitle id="adapters-connections">{t('adapters.connections')}</SectionTitle>
        {items}
      </section>
      <section aria-labelledby="adapters-models">
        <SectionTitle id="adapters-models">{t('adapters.models')}</SectionTitle>
        {permissions.includes(MODELS_PERMISSION) ? (
          <p>
            {t('adapters.modelsMoved')}{' '}
            <Link to="/admin/models" className="underline">
              {t('adapters.modelsLink')}
            </Link>
          </p>
        ) : (
          <p className="text-muted-foreground">{t('adapters.modelsForbidden', { permission: MODELS_PERMISSION })}</p>
        )}
      </section>
    </>
  );
}
