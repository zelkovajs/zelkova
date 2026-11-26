import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { recentRunsQuery, workflowsQuery } from '../client.js';
import { ErrorMessage, Loading, PageTitle, RunTable, SectionTitle } from '../components.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card.js';

const RECENT_RUNS = 10;

/** `/`: the workflows that the person may run, and their recent runs. */
export function HomePage() {
  const workflows = useQuery(workflowsQuery);
  const runs = useQuery(recentRunsQuery(RECENT_RUNS));
  return (
    <>
      <PageTitle>{t('home.title')}</PageTitle>
      <section aria-labelledby="home-workflows">
        <SectionTitle id="home-workflows">{t('home.workflows')}</SectionTitle>
        {workflows.isPending ? (
          <Loading />
        ) : workflows.isError ? (
          <ErrorMessage error={workflows.error} />
        ) : workflows.data.length === 0 ? (
          <p className="text-muted-foreground">{t('workflows.none')}</p>
        ) : (
          <ul className="mb-4 grid gap-3 sm:grid-cols-2">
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
                  </CardHeader>
                </Card>
              </li>
            ))}
          </ul>
        )}
        <Button asChild variant="link" className="px-0">
          <Link to="/workflows">{t('home.allWorkflows')}</Link>
        </Button>
      </section>
      <section aria-labelledby="home-runs">
        <SectionTitle id="home-runs">{t('home.recentRuns')}</SectionTitle>
        {runs.isPending ? (
          <Loading />
        ) : runs.isError ? (
          <ErrorMessage error={runs.error} />
        ) : runs.data.items.length === 0 ? (
          <p className="text-muted-foreground">{t('runs.none')}</p>
        ) : (
          <RunTable runs={runs.data.items} />
        )}
        <Button asChild variant="link" className="px-0">
          <Link to="/runs">{t('home.allRuns')}</Link>
        </Button>
      </section>
    </>
  );
}
