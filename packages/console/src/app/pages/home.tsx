import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { recentRunsQuery, workflowsQuery } from '../client.js';
import { ErrorMessage, Loading, RunTable } from '../components.js';
import { t } from '../messages.js';

const RECENT_RUNS = 10;

/** `/`: the workflows that the person may run, and their recent runs. */
export function HomePage() {
  const workflows = useQuery(workflowsQuery);
  const runs = useQuery(recentRunsQuery(RECENT_RUNS));
  return (
    <>
      <h1>{t('home.title')}</h1>
      <section aria-labelledby="home-workflows">
        <h2 id="home-workflows">{t('home.workflows')}</h2>
        {workflows.isPending ? (
          <Loading />
        ) : workflows.isError ? (
          <ErrorMessage error={workflows.error} />
        ) : workflows.data.length === 0 ? (
          <p>{t('workflows.none')}</p>
        ) : (
          <ul className="cards">
            {workflows.data.map((workflow) => (
              <li key={workflow.name}>
                <Link to="/workflows/$name" params={{ name: workflow.name }}>
                  {workflow.name}
                </Link>
                <p>{workflow.description}</p>
              </li>
            ))}
          </ul>
        )}
        <Link to="/workflows">{t('home.allWorkflows')}</Link>
      </section>
      <section aria-labelledby="home-runs">
        <h2 id="home-runs">{t('home.recentRuns')}</h2>
        {runs.isPending ? (
          <Loading />
        ) : runs.isError ? (
          <ErrorMessage error={runs.error} />
        ) : runs.data.items.length === 0 ? (
          <p>{t('runs.none')}</p>
        ) : (
          <RunTable runs={runs.data.items} />
        )}
        <Link to="/runs">{t('home.allRuns')}</Link>
      </section>
    </>
  );
}
