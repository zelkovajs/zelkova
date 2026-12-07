import { useQuery } from '@tanstack/react-query';

import type { ToolsDescription } from '../api.js';
import { LIST_REFRESH_MS, api } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const CONTEXTS_KEY = ['admin-contexts'] as const;

type ContextView = ToolsDescription['contexts'][number];
type ToolView = ToolsDescription['tools'][number];

/** A list of permissions as code, or a dash for an empty list. */
function Permissions({ permissions }: { permissions: readonly string[] }) {
  if (permissions.length === 0) return <span className="text-muted-foreground">{t('contexts.noPermission')}</span>;
  return <span className="font-mono text-xs break-all">{permissions.join(', ')}</span>;
}

/**
 * `/admin/contexts`: each data context with its operations and its model restriction, and
 * each tool, from `GET /v1/admin/contexts`. The page only reads. The navigation shows it to
 * each administrator: a person with a `zelkova:` permission. The API checks the same rule.
 */
export function ContextsPage() {
  const description = useQuery({
    queryKey: CONTEXTS_KEY,
    queryFn: ({ signal }) => api.request<ToolsDescription>('/v1/admin/contexts', { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
  if (description.isPending) return <Loading />;
  // A failed refresh keeps the last description, and shows the error above it.
  if (description.data === undefined) {
    return (
      <>
        <PageTitle>{t('contexts.title')}</PageTitle>
        <ErrorMessage error={description.error} />
      </>
    );
  }
  return (
    <>
      <PageTitle>{t('contexts.title')}</PageTitle>
      {description.isError && <ErrorMessage error={description.error} />}
      <p className="mb-3 text-sm text-muted-foreground">{t('contexts.help')}</p>
      <section aria-labelledby="contexts-contexts">
        <SectionTitle id="contexts-contexts">{t('contexts.contexts')}</SectionTitle>
        {description.data.contexts.length === 0 ? (
          <p className="text-muted-foreground">{t('contexts.none')}</p>
        ) : (
          description.data.contexts.map((context) => <ContextSection key={context.name} context={context} />)
        )}
      </section>
      <ToolsSection tools={description.data.tools} />
    </>
  );
}

/** One data context: its model restriction, its adapters and the table of its operations. */
function ContextSection({ context }: { context: ContextView }) {
  const headingId = `context-${context.name}`;
  return (
    <section aria-labelledby={headingId} data-context={context.name} className="mb-6">
      <h3 id={headingId} className="mb-2 font-mono font-semibold">
        {context.name}
      </h3>
      <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t('contexts.restriction')}</dt>
        <dd data-context-restriction={context.restrictedModels === null ? 'none' : context.restrictedModels.join(',')}>
          {context.restrictedModels === null ? (
            t('contexts.notRestricted')
          ) : context.restrictedModels.length === 0 ? (
            <Badge variant="destructive">{t('contexts.noModel')}</Badge>
          ) : (
            <>
              <span className="mr-2">{t('contexts.restrictedTo')}</span>
              {context.restrictedModels.map((model) => (
                <Badge key={model} variant="secondary" className="mr-1 font-mono">
                  {model}
                </Badge>
              ))}
            </>
          )}
        </dd>
        <dt className="text-muted-foreground">{t('contexts.adapters')}</dt>
        <dd className="font-mono">{context.adapters.length === 0 ? <span className="font-sans text-muted-foreground">{t('contexts.noAdapter')}</span> : context.adapters.join(', ')}</dd>
      </dl>
      {context.operations.length === 0 ? (
        <p className="text-muted-foreground">{t('contexts.noOperation')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('contexts.column.operation')}</TableHead>
              <TableHead scope="col">{t('contexts.column.permissions')}</TableHead>
              <TableHead scope="col">{t('contexts.column.effect')}</TableHead>
              <TableHead scope="col">{t('contexts.column.onSourceFailure')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {context.operations.map((operation) => (
              <TableRow key={operation.name} data-operation={`${context.name}.${operation.name}`}>
                <TableCell className="font-mono">{operation.name}</TableCell>
                <TableCell>
                  <Permissions permissions={operation.permissions} />
                </TableCell>
                <TableCell>{t(`contexts.effect.${operation.effect}` as MessageKey)}</TableCell>
                <TableCell>{t(`contexts.onSourceFailure.${operation.onSourceFailure}` as MessageKey)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/** Each tool of the application, with its effect and its permissions. */
function ToolsSection({ tools }: { tools: readonly ToolView[] }) {
  return (
    <section aria-labelledby="contexts-tools">
      <SectionTitle id="contexts-tools">{t('contexts.tools')}</SectionTitle>
      {tools.length === 0 ? (
        <p className="text-muted-foreground">{t('contexts.toolsNone')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('contexts.tool.column.name')}</TableHead>
              <TableHead scope="col">{t('contexts.tool.column.description')}</TableHead>
              <TableHead scope="col">{t('contexts.tool.column.effect')}</TableHead>
              <TableHead scope="col">{t('contexts.tool.column.permissions')}</TableHead>
              <TableHead scope="col">{t('contexts.tool.column.repeatSafe')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tools.map((tool) => (
              <TableRow key={tool.name} data-tool={tool.name}>
                <TableCell className="font-mono">{tool.name}</TableCell>
                <TableCell className="whitespace-normal">{tool.description}</TableCell>
                <TableCell>
                  <Badge variant={tool.effect === 'action' ? 'outline' : 'secondary'}>{t(`contexts.toolEffect.${tool.effect}` as MessageKey)}</Badge>
                </TableCell>
                <TableCell>
                  <Permissions permissions={tool.permissions} />
                </TableCell>
                <TableCell>{tool.repeatSafe ? t('contexts.yes') : t('contexts.no')}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
