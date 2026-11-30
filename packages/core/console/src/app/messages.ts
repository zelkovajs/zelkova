/**
 * The message catalog of the console. Each visible string of the console comes from
 * this catalog. Version 0 ships English only. A new language adds one more catalog
 * with the same keys.
 */
export const en = {
  'app.title': 'Zelkova',
  'app.loading': 'Loading…',
  'nav.label': 'Main',
  'nav.home': 'Home',
  'nav.workflows': 'Workflows',
  'nav.runs': 'Runs',
  'nav.logs': 'Logs',
  'nav.account': 'Signed-in account',
  'nav.signOut': 'Sign out',

  'signIn.title': 'Sign in',
  'signIn.email': 'Email',
  'signIn.password': 'Password',
  'signIn.submit': 'Sign in',
  'signIn.pending': 'Signing in…',
  'signIn.failed': 'The email or the password is not correct.',

  'invite.title': 'Accept the invitation',
  'invite.intro': 'You have an invitation to Zelkova as {name} ({email}). Choose a password to sign in.',
  'invite.expires': 'The invitation expires at {time}.',
  'invite.password': 'New password',
  'invite.confirm': 'Type the password again',
  'invite.mismatch': 'The two passwords are not the same.',
  'invite.submit': 'Accept and sign in',
  'invite.pending': 'Accepting…',
  'invite.invalid': 'This invitation does not exist, was used, or expired. Ask an administrator for a new invitation.',

  'home.title': 'Home',
  'home.workflows': 'Workflows you can run',
  'home.recentRuns': 'Your recent runs',
  'home.allWorkflows': 'All workflows',
  'home.allRuns': 'All runs',

  'workflows.title': 'Workflows',
  'workflows.none': 'You cannot run a workflow. Ask an administrator for a role.',
  'workflows.version': 'Version {version}',
  'workflow.notFound': 'This workflow does not exist, or you cannot run it.',
  'workflow.start': 'Start',
  'workflow.starting': 'Starting…',
  'workflow.back': 'All workflows',

  'runs.title': 'Runs',
  'runs.none': 'You have no runs.',
  'runs.more': 'Show more',
  'runs.column.run': 'Run',
  'runs.column.workflow': 'Workflow',
  'runs.column.status': 'Status',
  'runs.column.created': 'Created',

  'run.title': 'Run {id}',
  'run.workflow': 'Workflow',
  'run.status': 'Status',
  'run.trigger': 'Trigger',
  'run.created': 'Created',
  'run.started': 'Started',
  'run.finished': 'Finished',
  'run.duration': 'Duration',
  'run.cancelReason': 'Cancel reason',
  'run.result': 'Result',
  'run.error': 'Error',
  'run.errorStep': 'Step {step}',
  'run.noResult': 'The run has no result.',
  'run.following': 'This page shows each change of the run when it occurs.',
  'run.followFailed': 'The page cannot get the changes of the run now. It tries again in a few seconds.',
  'run.notSet': '—',
  'run.logs': 'Logs',
  'run.noLogs': 'The run has no log entries yet.',

  'logs.title': 'Logs',
  'logs.filters': 'Filters',
  'logs.kind': 'Kind',
  'logs.kindAll': 'All kinds',
  'logs.account': 'Account ID',
  'logs.run': 'Run ID',
  'logs.since': 'From',
  'logs.until': 'Before',
  'logs.apply': 'Apply',
  'logs.clear': 'Clear',
  'logs.none': 'No log entry matches the filters.',
  'logs.more': 'Show more',
  'logs.column.time': 'Time',
  'logs.column.kind': 'Kind',
  'logs.column.outcome': 'Outcome',
  'logs.column.account': 'Account',
  'logs.column.run': 'Run',
  'logs.column.name': 'Name',
  'logs.column.details': 'Details',
  'logs.details': 'Details of {id}',
  'logs.show': 'Show',

  'status.queued': 'Queued',
  'status.running': 'Running',
  'status.waiting': 'Waiting',
  'status.succeeded': 'Succeeded',
  'status.failed': 'Failed',
  'status.cancelled': 'Cancelled',

  'error.title': 'The request failed',
  'error.forbidden': 'This needs a permission that you do not have: {missing}.',
  'error.forbiddenNoName': 'You do not have the permission for this action.',
  'error.notFound': 'Not found or not yours.',
  'error.rateLimited': 'Zelkova received too many requests. Wait a moment and try again.',
  'error.server': 'Zelkova had a problem. Give this request ID to support: {requestId}.',
  'error.serverNoId': 'Zelkova had a problem. Try again later.',
  'error.network': 'The console cannot reach Zelkova. Check the connection and try again.',
  'error.invalid': 'The input is not valid.',
  'error.unknown': 'The request failed.',
  'error.pageNotFound': 'This page does not exist.',
} as const;

export type MessageKey = keyof typeof en;

/** The catalog of each language. The console uses English. */
export const catalogs: Readonly<Record<string, Readonly<Record<MessageKey, string>>>> = { en };

let active: Readonly<Record<MessageKey, string>> = en;

/** Selects the catalog of a language. An unknown language keeps English. */
export function setLanguage(language: string): void {
  active = catalogs[language] ?? en;
}

/** Returns the message of the key, with each `{name}` replaced by its value. */
export function t(key: MessageKey, values: Readonly<Record<string, string | number>> = {}): string {
  return active[key].replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : match,
  );
}
