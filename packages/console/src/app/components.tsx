import { Link } from '@tanstack/react-router';

import { ApiError } from './api.js';
import type { RunStatus, RunView } from './api.js';
import { describeError, inputIssues } from './errors.js';
import { formatTime, formatValue } from './format.js';
import { t } from './messages.js';
import type { MessageKey } from './messages.js';

/** An error as a message. React shows each string as text, so no HTML from the API can run. */
export function ErrorMessage({ error }: { error: unknown }) {
  const issues = error instanceof ApiError && error.status === 400 ? inputIssues(error) : [];
  return (
    <div className="error" role="alert">
      <p>{describeError(error)}</p>
      {issues.length > 0 && (
        <ul>
          {issues.map((issue, index) => (
            <li key={index}>{issue}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function Loading() {
  return <p className="muted">{t('app.loading')}</p>;
}

export function statusLabel(status: RunStatus): string {
  return t(`status.${status}` as MessageKey);
}

export function StatusBadge({ status }: { status: RunStatus }) {
  return (
    <span className={`status status-${status}`} data-run-status={status}>
      {statusLabel(status)}
    </span>
  );
}

/**
 * A value of the API as text: a string as it is, and each other value as formatted
 * JSON. The `<pre>` element holds a text node. A link or a script in the value stays text.
 */
export function ValueText({ value, label }: { value: unknown; label: string }) {
  return (
    <pre className="value" aria-label={label}>
      {formatValue(value)}
    </pre>
  );
}

export function RunTable({ runs }: { runs: readonly RunView[] }) {
  return (
    <table className="runs">
      <thead>
        <tr>
          <th scope="col">{t('runs.column.run')}</th>
          <th scope="col">{t('runs.column.workflow')}</th>
          <th scope="col">{t('runs.column.status')}</th>
          <th scope="col">{t('runs.column.created')}</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <td>
              <Link to="/runs/$id" params={{ id: run.id }}>
                {run.id}
              </Link>
            </td>
            <td>{run.workflow}</td>
            <td>
              <StatusBadge status={run.status} />
            </td>
            <td>{formatTime(run.createdAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
