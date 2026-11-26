import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { workflowsQuery } from '../client.js';
import { ErrorMessage, Loading, PageTitle } from '../components.js';
import { t } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from '../ui/card.js';

/** `/workflows`: each workflow that the person may run, with its description and version. */
export function WorkflowsPage() {
  const workflows = useQuery(workflowsQuery);
  return (
    <>
      <PageTitle>{t('workflows.title')}</PageTitle>
      {workflows.isPending ? (
        <Loading />
      ) : workflows.isError ? (
        <ErrorMessage error={workflows.error} />
      ) : workflows.data.length === 0 ? (
        <p className="text-muted-foreground">{t('workflows.none')}</p>
      ) : (
        <ul className="grid gap-3">
          {workflows.data.map((workflow) => (
            <li key={workflow.name}>
              <Card className="gap-2 py-4">
                <CardHeader className="px-4">
                  <CardTitle>
                    <Link to="/workflows/$name" params={{ name: workflow.name }} className="underline-offset-4 hover:underline">
                      {workflow.name}
                    </Link>
                  </CardTitle>
                  <CardDescription>{workflow.description}</CardDescription>
                  <CardAction>
                    <Badge variant="outline">{t('workflows.version', { version: workflow.version })}</Badge>
                  </CardAction>
                </CardHeader>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
