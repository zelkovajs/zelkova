import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment } from 'react';
import type { ReactNode } from 'react';

import type { ConnectionDetails, ConnectionList } from '../api.js';
import { LIST_REFRESH_MS, api, browserConnectionsQuery } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { formatTime } from '../format.js';
import { APP_TITLE, t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const CONNECTIONS_KEY = ['admin-connections'] as const;

type Status = ConnectionList['items'][number]['status'];

/** The status of a connection. */
function StatusBadge({ status }: { status: Status }) {
  return (
    <Badge variant={status === 'available' ? 'secondary' : 'destructive'} data-connection-status={status}>
      {t(`adapters.connection.status.${status}` as MessageKey)}
    </Badge>
  );
}

/** The last error of a connection. */
function LastError({ code, at }: { code: string | null; at: string | null }) {
  if (code === null) return <span className="text-muted-foreground">{t('adapters.connection.noError')}</span>;
  return (
    <>
      <span className="font-mono">{code}</span>
      <span className="ml-2 text-xs text-muted-foreground">{formatTime(at)}</span>
    </>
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
 * The data sources of the Connections page: the state of each data and storage adapter of the
 * application, from `GET /v1/admin/connections`. The route needs `zelkova:adapters`.
 */
export function DataSources() {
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
    return <ErrorMessage error={connections.error} />;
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
              <Link to="/data-sources/$name" params={{ name: connection.adapter }} className="underline-offset-4 hover:underline">
                {connection.adapter}
              </Link>
              <BrowserLink name={browserConnections.get(connection.adapter)} />
            </TableCell>
            <TableCell>{connection.kind}</TableCell>
            <TableCell className="font-mono text-xs">
              {connection.secret ?? <span className="font-sans text-muted-foreground">{t('adapters.connection.noSecret')}</span>}
            </TableCell>
            <TableCell>
              <StatusBadge status={connection.status} />
            </TableCell>
            <TableCell>
              <LastError code={connection.lastErrorCode} at={connection.lastErrorAt} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  return (
    <>
      {connections.isError && <ErrorMessage error={connections.error} />}
      {items}
    </>
  );
}

/** A section of the page of a data source: a title, one line of text and the content. */
function DetailSection({ id, title, intro, children }: { id: string; title: string; intro: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id}>
      <SectionTitle id={id}>{title}</SectionTitle>
      <p className="mb-3 text-sm text-muted-foreground">{intro}</p>
      {children}
    </section>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground">{children}</p>;
}

/** What Zelkova can run: the operations of a database adapter. */
function Operations({ type, operations }: Pick<ConnectionDetails, 'type' | 'operations'>) {
  // The line of the section states the access to the files.
  if (type === 'storage') return null;
  if (operations === null) return <Note>{t('dataSource.operationsUnknown', { app: APP_TITLE })}</Note>;
  if (operations.length === 0) return <Note>{t('dataSource.operationsNone')}</Note>;
  return (
    <Table className="mb-4">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('dataSource.column.operation')}</TableHead>
          <TableHead scope="col">{t('dataSource.column.effect')}</TableHead>
          <TableHead scope="col">{t('dataSource.column.statement')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {operations.map((operation) => (
          <TableRow key={operation.name} data-source-operation={operation.name}>
            <TableCell className="align-top font-mono">{operation.name}</TableCell>
            <TableCell className="align-top">
              <Badge variant={operation.effect === 'write' ? 'outline' : 'secondary'}>{t(`dataSource.effect.${operation.effect}` as MessageKey)}</Badge>
            </TableCell>
            <TableCell className="font-mono text-xs break-words whitespace-pre-wrap">{operation.statement}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** What the account can access, as the source states it. */
function AccountGrants({ grants }: Pick<ConnectionDetails, 'grants'>) {
  if (grants.status === 'unsupported') return <Note>{t('dataSource.grantsUnsupported')}</Note>;
  if (grants.status === 'failed') return <p className="text-destructive">{t('dataSource.grantsFailed', { code: grants.errorCode })}</p>;
  if (grants.items.length === 0) return <Note>{t('dataSource.grantsNone')}</Note>;
  return (
    <>
      {grants.truncated && <Note>{t('dataSource.grantsTruncated', { count: grants.items.length })}</Note>}
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('dataSource.column.object')}</TableHead>
            <TableHead scope="col">{t('dataSource.column.rights')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {grants.items.map((grant) => (
            <TableRow key={grant.name} data-source-grant={grant.name}>
              <TableCell className="font-mono">{grant.name}</TableCell>
              <TableCell className="whitespace-normal">
                {grant.rights.join(', ')}
                {grant.note !== null && <span className="ml-2 text-xs text-muted-foreground">{grant.note}</span>}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </>
  );
}

/**
 * `/data-sources/<name>`: one data source, from `GET /v1/admin/connections/<name>`. The
 * route needs `zelkova:adapters`. Each load reads the grants from the source, so the page
 * does not refresh itself.
 */
export function DataSourcePage({ name }: { name: string }) {
  const details = useQuery({
    queryKey: [...CONNECTIONS_KEY, name],
    queryFn: ({ signal }) => api.request<ConnectionDetails>(`/v1/admin/connections/${encodeURIComponent(name)}`, { signal }),
  });
  const browserConnection = (useQuery(browserConnectionsQuery).data ?? []).find((item) => item.adapter === name)?.name;
  if (details.isPending) return <Loading />;
  const view = details.data;
  return (
    <>
      <PageTitle>{name}</PageTitle>
      <p className="mb-4">
        <Link to="/connections" hash="data-sources" className="text-sm underline-offset-4 hover:underline">
          {t('connections.back')}
        </Link>
      </p>
      {details.isError && <ErrorMessage error={details.error} />}
      {view !== undefined && (
        <>
          <DetailSection id="data-source-source" title={t('dataSource.source')} intro={t('dataSource.sourceIntro')}>
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">{t('adapters.connection.column.kind')}</dt>
              <dd>
                {view.kind}
                <BrowserLink name={browserConnection} />
              </dd>
              {view.source?.map((item) => (
                <Fragment key={item.name}>
                  <dt className="text-muted-foreground">{item.name}</dt>
                  <dd className="font-mono text-xs break-all">{item.value}</dd>
                </Fragment>
              ))}
              <dt className="text-muted-foreground">{t('adapters.connection.column.secret')}</dt>
              <dd>{view.secret === null ? t('adapters.connection.noSecret') : <span className="font-mono text-xs">{view.secret}</span>}</dd>
              <dt className="text-muted-foreground">{t('adapters.connection.column.status')}</dt>
              <dd>
                <StatusBadge status={view.status} />
              </dd>
              <dt className="text-muted-foreground">{t('adapters.connection.column.lastError')}</dt>
              <dd>
                <LastError code={view.lastErrorCode} at={view.lastErrorAt} />
              </dd>
            </dl>
            {view.source === null && <Note>{t('dataSource.sourceUnknown')}</Note>}
          </DetailSection>
          <DetailSection id="data-source-operations" title={t('dataSource.operations', { app: APP_TITLE })} intro={t(view.type === 'storage' ? 'dataSource.files' : 'dataSource.operationsIntro')}>
            <Operations type={view.type} operations={view.operations} />
          </DetailSection>
          <DetailSection id="data-source-grants" title={t('dataSource.grants')} intro={t('dataSource.grantsIntro')}>
            {view.status === 'available' ? <AccountGrants grants={view.grants} /> : <Note>{t('dataSource.grantsUnavailable')}</Note>}
          </DetailSection>
        </>
      )}
    </>
  );
}
