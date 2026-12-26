import type { QueryClient } from '@tanstack/react-query';
import { Outlet, createRootRouteWithContext, createRoute, createRouter, redirect } from '@tanstack/react-router';
import type { ParsedLocation } from '@tanstack/react-router';

import { meQuery, onUnauthorized } from './client.js';
import { ErrorAlert, ErrorMessage, Loading } from './components.js';
import { isUnauthenticated } from './errors.js';
import { t } from './messages.js';
import { AccountPage } from './pages/account.js';
import { AdminsPage } from './pages/admins.js';
import { DataSourcePage } from './pages/adapters.js';
import { ConnectionPage, ConnectionsPage } from './pages/connections.js';
import { ConsentPage } from './pages/consent.js';
import { ContextsPage } from './pages/contexts.js';
import { EnrollPage } from './pages/enroll.js';
import { HomePage } from './pages/home.js';
import { InboxPage } from './pages/inbox.js';
import { InvitePage } from './pages/invite.js';
import { LandingPage } from './pages/landing.js';
import { Layout } from './pages/layout.js';
import { LinkPage } from './pages/link.js';
import { LinkCallbackPage } from './pages/link-callback.js';
import { LoginViewPage } from './pages/login-view.js';
import { LogsPage } from './pages/logs.js';
import { ModelsPage } from './pages/models.js';
import { PeoplePage } from './pages/people.js';
import { RolesPage } from './pages/roles.js';
import { RunPage } from './pages/run.js';
import { RunsPage } from './pages/runs.js';
import { NewSchedulePage, SchedulesPage } from './pages/schedules.js';
import { SecretsPage } from './pages/secrets.js';
import { SignInPage } from './pages/sign-in.js';
import { SystemPage } from './pages/system.js';
import { WorkflowPage } from './pages/workflow.js';
import { WorkflowsPage } from './pages/workflows.js';

interface RouterContext {
  queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
  notFoundComponent: () => (
    <main className="mx-auto max-w-5xl p-4">
      <ErrorAlert>
        <p>{t('error.pageNotFound')}</p>
      </ErrorAlert>
    </main>
  ),
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  validateSearch: (search: Record<string, unknown>): { return?: string } =>
    typeof search['return'] === 'string' ? { return: search['return'] } : {},
  component: function SignIn() {
    const search = signInRoute.useSearch();
    return <SignInPage returnPath={search.return} />;
  },
});

/** The enrollment of an owner or an administrator with no factor. It keeps the query of `/sign-in`. */
const enrollRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/enroll',
  validateSearch: (search: Record<string, unknown>): { return?: string } =>
    typeof search['return'] === 'string' ? { return: search['return'] } : {},
  component: function Enroll() {
    const search = enrollRoute.useSearch();
    return <EnrollPage returnPath={search.return} />;
  },
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$token',
  component: function Invite() {
    const { token } = inviteRoute.useParams();
    return <InvitePage token={token} />;
  },
});

/** Reads `GET /v1/me`. A `401` sends the person to sign-in, with the page as `return`. */
async function requireSession({ context, location }: { context: RouterContext; location: ParsedLocation }): Promise<void> {
  try {
    await context.queryClient.ensureQueryData(meQuery);
  } catch (error) {
    if (isUnauthenticated(error)) throw redirect({ to: '/sign-in', search: { return: location.href }, replace: true });
    throw error;
  }
}

/**
 * `/consent` needs a session, but it has no header and no navigation. The page reads
 * the signed query of its first page load, so the route reads no search value.
 */
const consentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/consent',
  beforeLoad: requireSession,
  component: ConsentPage,
  pendingComponent: Loading,
  errorComponent: ({ error }) => (
    <main>
      <ErrorMessage error={error} />
    </main>
  ),
});

/** The pages after sign-in. Each one first reads `GET /v1/me`. A `401` sends the person to sign-in. */
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  beforeLoad: requireSession,
  component: Layout,
  pendingComponent: Loading,
  errorComponent: ({ error }) => (
    <main>
      <ErrorMessage error={error} />
    </main>
  ),
});

/** `/` shows the Apps page when `console.links` has entries. Else it sends the person to Home. */
const landingRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/',
  beforeLoad: ({ context }) => {
    // The app route loaded `GET /v1/me` before this check.
    const links = context.queryClient.getQueryData(meQuery.queryKey)?.console.links ?? [];
    if (links.length === 0) throw redirect({ to: '/home', replace: true });
  },
  component: LandingPage,
});

const homeRoute = createRoute({ getParentRoute: () => appRoute, path: '/home', component: HomePage });

const workflowsRoute = createRoute({ getParentRoute: () => appRoute, path: '/workflows', component: WorkflowsPage });

const workflowRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/workflows/$name',
  component: function Workflow() {
    const { name } = workflowRoute.useParams();
    return <WorkflowPage key={name} name={name} />;
  },
});

const runsRoute = createRoute({ getParentRoute: () => appRoute, path: '/runs', component: RunsPage });

const runRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/runs/$id',
  component: function Run() {
    const { id } = runRoute.useParams();
    return <RunPage key={id} id={id} />;
  },
});

const inboxRoute = createRoute({ getParentRoute: () => appRoute, path: '/inbox', component: InboxPage });

const connectionsRoute = createRoute({ getParentRoute: () => appRoute, path: '/connections', component: ConnectionsPage });

const connectionRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/connections/$name',
  // `login=done` comes from the login view after a saved session.
  validateSearch: (search: Record<string, unknown>): { login?: 'done' } => (search['login'] === 'done' ? { login: 'done' } : {}),
  component: function Connection() {
    const { name } = connectionRoute.useParams();
    const { login } = connectionRoute.useSearch();
    return <ConnectionPage key={name} name={name} loginDone={login === 'done'} />;
  },
});

/** One data source (#949). It has its own path, because a browser connection can have the name of an adapter. */
const dataSourceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/data-sources/$name',
  component: function DataSource() {
    const { name } = dataSourceRoute.useParams();
    return <DataSourcePage key={name} name={name} />;
  },
});

/** The login view of a browser connection (#417). */
const loginViewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/connections/$name/login',
  component: function LoginView() {
    const { name } = loginViewRoute.useParams();
    return <LoginViewPage key={name} name={name} />;
  },
});

const accountRoute = createRoute({ getParentRoute: () => appRoute, path: '/account', component: AccountPage });

/** The redirect URL of the sign-in of a chat service: `identity.linkProviders`. */
const linkCallbackRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/account/link-callback',
  validateSearch: (search: Record<string, unknown>): { state?: string; code?: string } => ({
    ...(typeof search['state'] === 'string' ? { state: search['state'] } : {}),
    ...(typeof search['code'] === 'string' ? { code: search['code'] } : {}),
  }),
  component: function LinkCallback() {
    const { state, code } = linkCallbackRoute.useSearch();
    return <LinkCallbackPage state={state} code={code} />;
  },
});

const linkRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/link/$token',
  component: function Link() {
    const { token } = linkRoute.useParams();
    return <LinkPage key={token} token={token} />;
  },
});

const peopleRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/people', component: PeoplePage });

const schedulesRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/schedules', component: SchedulesPage });

const newScheduleRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/schedules/new', component: NewSchedulePage });

/** The old address of the chat services. The Connections page shows them since #942. */
const chatServicesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/admin/chat-services',
  beforeLoad: () => {
    throw redirect({ to: '/connections', hash: 'chat-services', replace: true });
  },
});

/** The old address of the data and storage adapters. The Connections page shows them since #942. */
const adaptersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/admin/adapters',
  beforeLoad: () => {
    throw redirect({ to: '/connections', hash: 'data-sources', replace: true });
  },
});

const secretsRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/secrets', component: SecretsPage });

const rolesRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/roles', component: RolesPage });

const contextsRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/contexts', component: ContextsPage });

const modelsRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/models', component: ModelsPage });

const logsRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/logs', component: LogsPage });

const systemRoute = createRoute({ getParentRoute: () => appRoute, path: '/admin/system', component: SystemPage });

const adminsRoute = createRoute({ getParentRoute: () => appRoute, path: '/owner/admins', component: AdminsPage });

const routeTree = rootRoute.addChildren([
  signInRoute,
  enrollRoute,
  inviteRoute,
  consentRoute,
  appRoute.addChildren([landingRoute, homeRoute, workflowsRoute, workflowRoute, runsRoute, runRoute, inboxRoute, connectionsRoute, connectionRoute, dataSourceRoute, loginViewRoute, accountRoute, linkCallbackRoute, linkRoute, peopleRoute, rolesRoute, schedulesRoute, newScheduleRoute, chatServicesRoute, adaptersRoute, secretsRoute, contextsRoute, modelsRoute, logsRoute, systemRoute, adminsRoute]),
]);

/** Pages that a person sees before sign-in. A `401` on them does not go to sign-in again. */
const PUBLIC_PATHS = ['/sign-in', '/enroll', '/invite/'];

export function createConsoleRouter(queryClient: QueryClient) {
  const router = createRouter({ routeTree, context: { queryClient }, defaultPreload: false });
  onUnauthorized(() => {
    const location = router.state.location;
    if (PUBLIC_PATHS.some((path) => location.pathname.startsWith(path))) return;
    // A later `401` also goes to sign-in, and keeps the page as the `return` parameter.
    void router.navigate({ to: '/sign-in', search: { return: location.href }, replace: true });
  });
  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createConsoleRouter>;
  }
}
