import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { workflowsQuery } from '../client.js';
import { ErrorMessage, Loading } from '../components.js';
import { t } from '../messages.js';

/** `/workflows`: each workflow that the person may run, with its description and version. */
export function WorkflowsPage() {
  const workflows = useQuery(workflowsQuery);
  return (
    <>
      <h1>{t('workflows.title')}</h1>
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
              <span className="muted"> {t('workflows.version', { version: workflow.version })}</span>
              <p>{workflow.description}</p>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
