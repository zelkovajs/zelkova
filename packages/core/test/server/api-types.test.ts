import type { FastifyInstance } from 'fastify';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { systemClock } from '../../src/contracts/index.js';
import type {
  Account,
  AdapterRegistrationList,
  AdminAccount,
  AdminAccountPage,
  Budget,
  BrowserConnection,
  BrowserConnectionList,
  BudgetList,
  ClientGrant,
  ClientGrantList,
  ConnectionList,
  ConnectionView,
  ConsoleLink,
  Explanation,
  Firing,
  FiringPage,
  InvitedAccount,
  IssuedServiceCredential,
  IssuedSessionFileKey,
  IssuedUploadCode,
  ServiceCredentialList,
  LinkBlockPage,
  LinkChallenge,
  LinkCode,
  LinkedIdentity,
  LinkedIdentityList,
  LinkStart,
  LogPage,
  Me,
  ModelList,
  RegisteredAdapter,
  ReissuedInvitation,
  Reply,
  RoleList,
  ToolsDescription,
  RotatedAdapterCredential,
  RunPage,
  RunStatus,
  RunView,
  Schedule,
  ScheduleList,
  StartableWorkflow,
  StartableWorkflowList,
  StepList,
  StepView,
  SystemInfo,
  UsageReport,
  UsageRow,
} from '../../src/contracts/index.js';
import type { ConnectionInfo, Explanation as AccessExplanation } from '../../src/access/index.js';
import type {
  Account as IdentityAccount,
  ClientGrant as IdentityClientGrant,
  IdentityAdmin,
  LinkedIdentity as IdentityLinkedIdentity,
} from '../../src/identity/index.js';
import type { LlmProvider } from '../../src/llm/index.js';
import type { LogPage as LoggerLogPage } from '../../src/logger/index.js';
import type { SchedulerAdmin } from '../../src/scheduler/index.js';
import type { BrowserConnections } from '../../src/browser/index.js';
import type { ToolsModule } from '../../src/tools/index.js';
import type { RunStatus as RuntimeRunStatus, RunView as RuntimeRunView, Runs, Router, StartableWorkflow as RuntimeWorkflow } from '../../src/runtime/index.js';
import { LOGIN_VIEW_ROUTE, registerApi } from '../../src/server/api.js';
import type { ApiOptions, ApiResponses } from '../../src/server/api.js';
import type { ConsoleLink as ServerConsoleLink } from '../../src/server/index.js';

// `registerApi` gives each route handler the type `ApiResponses[route]`, so the
// typecheck fails if a handler returns a different type. These checks tie each
// entry of `ApiResponses` to the type that `@zelkovajs/core/contracts` exports.

/** Each route of `ApiResponses`. The typecheck fails if this list misses a route or names an unknown one. */
const ROUTES: { readonly [R in keyof ApiResponses]: true } = {
  'GET /workflows': true,
  'POST /workflows/:name/runs': true,
  'GET /runs': true,
  'GET /runs/:id': true,
  'GET /runs/:id/logs': true,
  'GET /runs/:id/steps': true,
  'POST /runs/:id/answer': true,
  'POST /runs/:id/cancel': true,
  'GET /me': true,
  'GET /me/grants': true,
  'DELETE /me/grants/:id': true,
  'GET /me/link-challenges/:token': true,
  'POST /me/link-challenges/:token/confirm': true,
  'GET /me/links': true,
  'POST /me/links': true,
  'POST /me/links/callback': true,
  'DELETE /me/links/:id': true,
  'GET /admin/logs': true,
  'GET /admin/secrets': true,
  'POST /admin/secrets/reload': true,
  'PUT /admin/secrets/:name': true,
  'DELETE /admin/secrets/:name': true,
  'GET /admin/system': true,
  'GET /admin/accounts': true,
  'POST /admin/accounts': true,
  'POST /admin/accounts/:id/suspend': true,
  'POST /admin/accounts/:id/reactivate': true,
  'POST /admin/accounts/:id/invitation': true,
  'POST /admin/service-accounts': true,
  'GET /admin/accounts/:id/credentials': true,
  'POST /admin/accounts/:id/credentials': true,
  'DELETE /admin/credentials/:id': true,
  'GET /admin/accounts/:id/links': true,
  'DELETE /admin/links/:id': true,
  'GET /admin/link-blocks': true,
  'DELETE /admin/link-blocks': true,
  'PUT /admin/accounts/:id/roles/:role': true,
  'DELETE /admin/accounts/:id/roles/:role': true,
  'PUT /admin/accounts/:id/system-role': true,
  'GET /admin/roles': true,
  'GET /admin/contexts': true,
  'GET /admin/models': true,
  'PUT /admin/models/:name': true,
  'GET /admin/budgets': true,
  'GET /admin/budgets/:scope/:target': true,
  'PUT /admin/budgets/:scope/:target': true,
  'DELETE /admin/budgets/:scope/:target': true,
  'GET /admin/usage': true,
  'GET /admin/adapters': true,
  'POST /admin/adapters': true,
  'POST /admin/adapters/:id/rotate': true,
  'DELETE /admin/adapters/:id': true,
  'GET /admin/connections': true,
  'GET /admin/schedules': true,
  'GET /admin/schedules/workflows': true,
  'POST /admin/schedules': true,
  'GET /admin/schedules/:id': true,
  'PATCH /admin/schedules/:id': true,
  'DELETE /admin/schedules/:id': true,
  'POST /admin/schedules/:id/fire': true,
  'GET /admin/schedules/:id/firings': true,
  'GET /browser-connections': true,
  'GET /browser-connections/:name': true,
  'PATCH /browser-connections/:name': true,
  'PUT /browser-connections/:name/session': true,
  'DELETE /browser-connections/:name/session': true,
  'POST /browser-connections/:name/upload-codes': true,
  'POST /browser-connections/:name/session-file-keys': true,
  'PUT /browser-connections/:name/session-file': true,
  'POST /threads/:thread/messages': true,
  'GET /openapi.json': true,
};

describe('the response types of the /v1 routes', () => {
  it('are the types that the contracts export', () => {
    expectTypeOf<ApiResponses['GET /workflows']>().toEqualTypeOf<StartableWorkflowList>();
    expectTypeOf<ApiResponses['POST /workflows/:name/runs']>().toEqualTypeOf<RunView>();
    expectTypeOf<ApiResponses['GET /runs']>().toEqualTypeOf<RunPage>();
    expectTypeOf<ApiResponses['GET /runs/:id']>().toEqualTypeOf<RunView>();
    expectTypeOf<ApiResponses['GET /runs/:id/logs']>().toEqualTypeOf<LogPage>();
    expectTypeOf<ApiResponses['GET /runs/:id/steps']>().toEqualTypeOf<StepList>();
    expectTypeOf<ApiResponses['POST /runs/:id/answer']>().toEqualTypeOf<RunView>();
    expectTypeOf<ApiResponses['POST /runs/:id/cancel']>().toEqualTypeOf<RunView>();
    expectTypeOf<ApiResponses['GET /me']>().toEqualTypeOf<Me>();
    expectTypeOf<ApiResponses['GET /me/grants']>().toEqualTypeOf<ClientGrantList>();
    expectTypeOf<ApiResponses['GET /admin/logs']>().toEqualTypeOf<LogPage>();
    expectTypeOf<ApiResponses['GET /admin/accounts']>().toEqualTypeOf<AdminAccountPage>();
    expectTypeOf<ApiResponses['POST /admin/accounts']>().toEqualTypeOf<InvitedAccount>();
    expectTypeOf<ApiResponses['POST /admin/accounts/:id/invitation']>().toEqualTypeOf<ReissuedInvitation>();
    expectTypeOf<ApiResponses['POST /admin/service-accounts']>().toEqualTypeOf<AdminAccount>();
    expectTypeOf<ApiResponses['GET /admin/accounts/:id/credentials']>().toEqualTypeOf<ServiceCredentialList>();
    expectTypeOf<ApiResponses['POST /admin/accounts/:id/credentials']>().toEqualTypeOf<IssuedServiceCredential>();
    expectTypeOf<ApiResponses['GET /admin/roles']>().toEqualTypeOf<RoleList>();
    expectTypeOf<ApiResponses['GET /admin/contexts']>().toEqualTypeOf<ToolsDescription>();
    expectTypeOf<ApiResponses['GET /admin/system']>().toEqualTypeOf<SystemInfo>();
    expectTypeOf<ApiResponses['GET /admin/models']>().toEqualTypeOf<ModelList>();
    expectTypeOf<ApiResponses['GET /admin/budgets']>().toEqualTypeOf<BudgetList>();
    expectTypeOf<ApiResponses['GET /admin/budgets/:scope/:target']>().toEqualTypeOf<Budget>();
    expectTypeOf<ApiResponses['GET /admin/usage']>().toEqualTypeOf<UsageReport>();
    expectTypeOf<ApiResponses['GET /admin/adapters']>().toEqualTypeOf<AdapterRegistrationList>();
    expectTypeOf<ApiResponses['GET /me/links']>().toEqualTypeOf<LinkedIdentityList>();
    expectTypeOf<ApiResponses['POST /me/links']>().toEqualTypeOf<LinkStart>();
    expectTypeOf<ApiResponses['POST /me/links/callback']>().toEqualTypeOf<LinkedIdentity>();
    expectTypeOf<ApiResponses['GET /admin/accounts/:id/links']>().toEqualTypeOf<LinkedIdentityList>();
    expectTypeOf<ApiResponses['GET /admin/link-blocks']>().toEqualTypeOf<LinkBlockPage>();
    expectTypeOf<ApiResponses['GET /me/link-challenges/:token']>().toEqualTypeOf<LinkChallenge>();
    expectTypeOf<ApiResponses['POST /me/link-challenges/:token/confirm']>().toEqualTypeOf<LinkCode>();
    expectTypeOf<ApiResponses['POST /admin/adapters']>().toEqualTypeOf<RegisteredAdapter>();
    expectTypeOf<ApiResponses['POST /admin/adapters/:id/rotate']>().toEqualTypeOf<RotatedAdapterCredential>();
    expectTypeOf<ApiResponses['GET /admin/connections']>().toEqualTypeOf<ConnectionList>();
    expectTypeOf<ApiResponses['POST /threads/:thread/messages']>().toEqualTypeOf<Reply>();
    expectTypeOf<ApiResponses['GET /admin/schedules']>().toEqualTypeOf<ScheduleList>();
    expectTypeOf<ApiResponses['GET /admin/schedules/workflows']>().toEqualTypeOf<StartableWorkflowList>();
    expectTypeOf<ApiResponses['POST /admin/schedules']>().toEqualTypeOf<Schedule>();
    expectTypeOf<ApiResponses['POST /admin/schedules/:id/fire']>().toEqualTypeOf<Firing>();
    expectTypeOf<ApiResponses['GET /admin/schedules/:id/firings']>().toEqualTypeOf<FiringPage>();
    expectTypeOf<ApiResponses['GET /browser-connections']>().toEqualTypeOf<BrowserConnectionList>();
    expectTypeOf<ApiResponses['GET /browser-connections/:name']>().toEqualTypeOf<BrowserConnection>();
    expectTypeOf<ApiResponses['POST /browser-connections/:name/upload-codes']>().toEqualTypeOf<IssuedUploadCode>();
    expectTypeOf<ApiResponses['POST /browser-connections/:name/session-file-keys']>().toEqualTypeOf<IssuedSessionFileKey>();
  });

  it('are the types that the modules return', () => {
    expectTypeOf<RuntimeRunView>().toEqualTypeOf<RunView>();
    expectTypeOf<RuntimeRunStatus>().toEqualTypeOf<RunStatus>();
    expectTypeOf<RuntimeWorkflow>().toEqualTypeOf<StartableWorkflow>();
    expectTypeOf<Awaited<ReturnType<Router['startable']>>>().toEqualTypeOf<StartableWorkflow[]>();
    expectTypeOf<Awaited<ReturnType<Runs['get']>>>().toEqualTypeOf<RunView>();
    expectTypeOf<Awaited<ReturnType<Runs['list']>>>().toExtend<RunPage>();
    expectTypeOf<Awaited<ReturnType<Runs['answer']>>>().toEqualTypeOf<RunView>();
    expectTypeOf<Awaited<ReturnType<Runs['cancel']>>>().toEqualTypeOf<RunView>();
    expectTypeOf<Awaited<ReturnType<Runs['steps']>>>().toEqualTypeOf<StepView[]>();
    expectTypeOf<LoggerLogPage>().toEqualTypeOf<LogPage>();
    expectTypeOf<IdentityAccount>().toEqualTypeOf<Account>();
    expectTypeOf<IdentityClientGrant>().toEqualTypeOf<ClientGrant>();
    expectTypeOf<IdentityLinkedIdentity>().toEqualTypeOf<LinkedIdentity>();
    expectTypeOf<Awaited<ReturnType<IdentityAdmin['reissueInvite']>>>().toEqualTypeOf<ReissuedInvitation>();
    expectTypeOf<Awaited<ReturnType<IdentityAdmin['registerAdapter']>>>().toEqualTypeOf<RegisteredAdapter>();
    expectTypeOf<Awaited<ReturnType<IdentityAdmin['issueServiceCredential']>>>().toEqualTypeOf<IssuedServiceCredential>();
    expectTypeOf<AccessExplanation>().toEqualTypeOf<Explanation>();
    expectTypeOf<ConnectionInfo>().toEqualTypeOf<ConnectionView>();
    expectTypeOf<ReturnType<ToolsModule['describe']>>().toEqualTypeOf<ToolsDescription>();
    expectTypeOf<ServerConsoleLink>().toEqualTypeOf<ConsoleLink>();
    expectTypeOf<Awaited<ReturnType<SchedulerAdmin['create']>>>().toEqualTypeOf<Schedule>();
    expectTypeOf<Awaited<ReturnType<SchedulerAdmin['firings']>>>().toEqualTypeOf<FiringPage>();
    expectTypeOf<Awaited<ReturnType<BrowserConnections['get']>>>().toEqualTypeOf<BrowserConnection>();
    expectTypeOf<Awaited<ReturnType<BrowserConnections['createUploadCode']>>>().toEqualTypeOf<IssuedUploadCode>();
    expectTypeOf<Awaited<ReturnType<BrowserConnections['createSessionFileKey']>>>().toEqualTypeOf<IssuedSessionFileKey>();
    expectTypeOf<Awaited<ReturnType<LlmProvider['admin']['budgets']>>>().toEqualTypeOf<Budget[]>();
    expectTypeOf<Awaited<ReturnType<LlmProvider['admin']['usage']>>>().toEqualTypeOf<UsageRow[]>();
  });

  it('cover each route that registerApi registers', () => {
    const registered: string[] = [];
    const api = {
      addHook: () => undefined,
      route: (options: { method: string; url: string }) => {
        registered.push(`${options.method} ${options.url}`);
      },
    } as unknown as FastifyInstance;
    const options = {
      modules: {},
      origins: new Set<string>(),
      consoleLinks: [],
      clock: systemClock,
      draining: new AbortController().signal,
    } as unknown as ApiOptions;
    registerApi(api, options);
    // The outbox routes are outside `ApiResponses`, because no caller of the OpenAPI description can use them.
    const outbox = ['GET /adapter/outbox', 'POST /adapter/outbox/ack'];
    // The login view is a WebSocket with no JSON body.
    const websocket = [`GET ${LOGIN_VIEW_ROUTE}`];
    expect(registered.sort()).toEqual([...Object.keys(ROUTES), ...outbox, ...websocket].sort());
  });
});
