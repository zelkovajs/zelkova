import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {} from '@fastify/websocket';
import type { z } from 'zod';

import { ACCOUNTS_PERMISSION, ADAPTERS_PERMISSION, ZelkovaError } from '../contracts/index.js';
import { RUNS_ALL } from '../runtime/index.js';
import type {
  Account,
  AccountId,
  AdapterRegistrationId,
  AdapterRegistrationList,
  AdminAccount,
  AdminAccountPage,
  Budget,
  BrowserConnection,
  BrowserConnectionList,
  BudgetList,
  Caller,
  ConnectionList,
  ClientGrantList,
  Clock,
  Firing,
  FiringPage,
  GrantId,
  InternalRequest,
  InvitedAccount,
  IssuedServiceCredential,
  IssuedSessionFileKey,
  IssuedUploadCode,
  LoginViewMessage,
  ServiceCredentialList,
  LinkChallenge,
  LinkCode,
  LinkId,
  LinkStart,
  LinkedIdentity,
  LinkBlockPage,
  LinkedIdentityList,
  LogKind,
  LogPage,
  Me,
  ModelList,
  OutboxItem,
  RegisteredAdapter,
  IncomingMessage,
  ReissuedInvitation,
  Reply,
  RequestId,
  RoleHolder,
  RoleList,
  RotatedAdapterCredential,
  RunId,
  RunPage,
  RunView,
  Schedule,
  ScheduleId,
  ScheduleInput,
  SecretList,
  SecretReload,
  SystemInfo,
  ScheduleList,
  ServiceCredentialId,
  StartableWorkflowList,
  StepList,
  ThreadRef,
  ToolsDescription,
  UsageReport,
  WaitId,
} from '../contracts/index.js';
import { descriptionOf, grantsOf } from '../access/index.js';
import { loginViewport } from '../browser/index.js';
import type { LoginView, UploadCode } from '../browser/index.js';
import { ADAPTER_CREDENTIAL_PREFIX, ROLES_PERMISSION } from '../identity/index.js';
import { MODELS_PERMISSION, usageMonth } from '../llm/index.js';

import { PLATFORM_USER_HEADER, authenticate, bearerTokenOf, requireOrigin, requireSession, webHeaders } from './authenticate.js';
import { createOpenApiCache, routesFor } from './openapi.js';
import type { OpenApiDocument } from './openapi.js';
import {
  API_LIST_LIMIT_MAX,
  IDEMPOTENCY_KEY_PATTERN,
  SECRETS_PERMISSION,
  accountParams,
  accountRoleParams,
  ackBody,
  adapterParams,
  answerBody,
  browserConnectionParams,
  loginViewInput,
  loginViewQuery,
  cancelBody,
  completeLinkBody,
  createScheduleBody,
  createServiceAccountBody,
  credentialParams,
  getRunQuery,
  grantParams,
  incomingMessageBody,
  inviteBody,
  linkBlockQuery,
  listLinkBlocksQuery,
  linkParams,
  linkTokenParams,
  listAccountsQuery,
  listFiringsQuery,
  listLogsQuery,
  listRunLogsQuery,
  listRunsQuery,
  budgetBody,
  budgetParams,
  modelBody,
  modelParams,
  outboxQuery,
  patchBrowserConnectionBody,
  registerAdapterBody,
  runParams,
  scheduleParams,
  secretBody,
  secretParams,
  startBody,
  startLinkBody,
  sessionFileBody,
  storageStateBody,
  suspendBody,
  systemRoleBody,
  threadParams,
  usageQuery,
  updateScheduleBody,
  workflowParams,
} from './routes.js';
import type { ConsoleLink } from './settings.js';
import type { ServerModules } from './types.js';

/** The longest `?wait=` of `GET /v1/runs/{id}`, in seconds. A larger value counts as this one. */
export const MAX_WAIT_SECONDS = 30;
/** The route pattern of the chat endpoint, with the `/v1` prefix. */
export const CHAT_ROUTE_URL = '/v1/threads/:thread/messages';
/**
 * The route patterns of the outbox endpoints, with the `/v1` prefix. They take only the
 * credential of a chat service adapter without a platform user. No caller of the OpenAPI
 * description has that credential, so `ApiResponses` and the description do not hold them.
 */
export const OUTBOX_ROUTE_URLS: ReadonlySet<string> = new Set(['/v1/adapter/outbox', '/v1/adapter/outbox/ack']);
/**
 * The route of the login view WebSocket, under `/v1`. It sends no JSON body, so
 * `ApiResponses` and the OpenAPI description do not hold it.
 */
export const LOGIN_VIEW_ROUTE = '/browser-connections/:name/login-view';
/** The most bytes that wait to go to one login view. Above it, the view skips frames. */
const LOGIN_VIEW_BUFFER_BYTES = 1024 * 1024;
/** The header of the one-time upload code of a browser connection. */
export const UPLOAD_CODE_HEADER = 'zelkova-upload-code';
/** The routes, with the `/v1` prefix, that take an upload code in place of a credential. */
const UPLOAD_CODE_ROUTES: ReadonlySet<string> = new Set(['GET /v1/browser-connections/:name', 'PUT /v1/browser-connections/:name/session']);
export { API_LIST_LIMIT_MAX, SECRETS_PERMISSION };

export interface ApiOptions {
  modules: ServerModules;
  origins: ReadonlySet<string>;
  /** The links of `console.links`. `GET /v1/me` returns them, and the console shows them on its Apps page. */
  consoleLinks: readonly ConsoleLink[];
  clock: Clock;
  /** Returns the request ID that the server gave to the request. */
  requestIdOf(request: FastifyRequest): RequestId;
  /** Records the caller of a request, for the access log. */
  setCaller(request: FastifyRequest, caller: Caller): void;
  callerOf(request: FastifyRequest): Caller | undefined;
  /** Aborts when the server starts to shut down. Long polls then end at once. */
  draining: AbortSignal;
}

/**
 * The response body of each `/v1` route, by its method and its path under `/v1`.
 * The core contracts export each type that a console reads. A route handler must
 * return the type of its key, so the typecheck fails when a route and its type differ.
 */
export interface ApiResponses {
  'GET /workflows': StartableWorkflowList;
  'POST /workflows/:name/runs': RunView;
  'GET /runs': RunPage;
  'GET /runs/:id': RunView;
  'GET /runs/:id/logs': LogPage;
  'GET /runs/:id/steps': StepList;
  'POST /runs/:id/answer': RunView;
  'POST /runs/:id/cancel': RunView;
  'GET /me': Me;
  'GET /me/grants': ClientGrantList;
  'DELETE /me/grants/:id': null;
  'GET /me/link-challenges/:token': LinkChallenge;
  'POST /me/link-challenges/:token/confirm': LinkCode;
  'GET /me/links': LinkedIdentityList;
  'POST /me/links': LinkStart;
  'POST /me/links/callback': LinkedIdentity;
  'DELETE /me/links/:id': null;
  'GET /admin/logs': LogPage;
  'GET /admin/secrets': SecretList;
  'POST /admin/secrets/reload': SecretReload;
  'PUT /admin/secrets/:name': null;
  'DELETE /admin/secrets/:name': null;
  'GET /admin/system': SystemInfo;
  'GET /admin/accounts': AdminAccountPage;
  'POST /admin/accounts': InvitedAccount;
  'POST /admin/accounts/:id/suspend': null;
  'POST /admin/accounts/:id/reactivate': null;
  'POST /admin/accounts/:id/invitation': ReissuedInvitation;
  'POST /admin/service-accounts': AdminAccount;
  'GET /admin/accounts/:id/credentials': ServiceCredentialList;
  'POST /admin/accounts/:id/credentials': IssuedServiceCredential;
  'DELETE /admin/credentials/:id': null;
  'GET /admin/accounts/:id/links': LinkedIdentityList;
  'DELETE /admin/links/:id': null;
  'GET /admin/link-blocks': LinkBlockPage;
  'DELETE /admin/link-blocks': null;
  'PUT /admin/accounts/:id/roles/:role': null;
  'DELETE /admin/accounts/:id/roles/:role': null;
  'PUT /admin/accounts/:id/system-role': null;
  'GET /admin/roles': RoleList;
  'GET /admin/contexts': ToolsDescription;
  'GET /admin/models': ModelList;
  'PUT /admin/models/:name': null;
  'GET /admin/budgets': BudgetList;
  'GET /admin/budgets/:scope/:target': Budget;
  'PUT /admin/budgets/:scope/:target': null;
  'DELETE /admin/budgets/:scope/:target': null;
  'GET /admin/usage': UsageReport;
  'GET /admin/adapters': AdapterRegistrationList;
  'POST /admin/adapters': RegisteredAdapter;
  'POST /admin/adapters/:id/rotate': RotatedAdapterCredential;
  'DELETE /admin/adapters/:id': null;
  'GET /admin/connections': ConnectionList;
  'GET /admin/schedules': ScheduleList;
  'GET /admin/schedules/workflows': StartableWorkflowList;
  'POST /admin/schedules': Schedule;
  'GET /admin/schedules/:id': Schedule;
  'PATCH /admin/schedules/:id': Schedule;
  'DELETE /admin/schedules/:id': null;
  'POST /admin/schedules/:id/fire': Firing;
  'GET /admin/schedules/:id/firings': FiringPage;
  'GET /browser-connections': BrowserConnectionList;
  'GET /browser-connections/:name': BrowserConnection;
  'PATCH /browser-connections/:name': BrowserConnection;
  'PUT /browser-connections/:name/session': BrowserConnection;
  'DELETE /browser-connections/:name/session': null;
  'POST /browser-connections/:name/upload-codes': IssuedUploadCode;
  'POST /browser-connections/:name/session-file-keys': IssuedSessionFileKey;
  'PUT /browser-connections/:name/session-file': BrowserConnection;
  'POST /threads/:thread/messages': Reply;
  'GET /openapi.json': OpenApiDocument;
}

type ApiRoute = keyof ApiResponses;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

type Handler<R extends ApiRoute> = (context: { request: FastifyRequest; reply: FastifyReply; caller: Caller }) => Promise<ApiResponses[R]>;

/**
 * Parses one part of the request against its schema.
 * @throws {ZelkovaError} `invalid_input` with the issues in `details`.
 */
function parse<S extends z.ZodType>(schema: S, value: unknown, part: 'path' | 'query' | 'body'): z.infer<S> {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  throw new ZelkovaError('invalid_input', `The ${part} of the request is not valid.`, {
    part,
    issues: result.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
  });
}

/**
 * Reads the optional `Idempotency-Key` header.
 * @throws {ZelkovaError} `invalid_input` if the header is not 1 to 255 printable ASCII characters, or occurs two times.
 */
function idempotencyKeyOf(request: FastifyRequest): string | undefined {
  const key = request.headers['idempotency-key'];
  if (key === undefined) return undefined;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new ZelkovaError('invalid_input', 'The Idempotency-Key header must hold 1 to 255 printable ASCII characters.', {
      part: 'header',
      field: 'Idempotency-Key',
    });
  }
  return key;
}

/** Registers the `/v1` routes of milestones 1 to 4. */
export function registerApi(api: FastifyInstance, options: ApiOptions): void {
  const { modules, origins, clock, draining } = options;
  const { identity, access, router, runs, logger, store, llm, chat, schedules, tools, browser, chatAdapters } = modules;

  /** The platform user of a chat request without a link, by request. The chat route passes it to `chat.handleUnlinked`. */
  const unlinked = new WeakMap<FastifyRequest, { adapterId: AdapterRegistrationId; platformUserId: string }>();
  /** The chat service adapter of an outbox request, by request. */
  const outboxAdapters = new WeakMap<FastifyRequest, AdapterRegistrationId>();
  /** The upload code of a browser connection request that sent no other credential, by request. */
  const uploadCodes = new WeakMap<FastifyRequest, string>();

  /**
   * Authenticates an outbox request: the adapter credential without a platform user.
   * @throws {ZelkovaError} `unauthenticated` without a valid credential, and
   *   `permission_denied` with `details.reason = 'adapter_required'` for each other valid credential.
   */
  const authenticateOutbox = async (request: FastifyRequest, reply: FastifyReply): Promise<AdapterRegistrationId> => {
    const token = bearerTokenOf(request.headers.authorization ?? '');
    if (token !== null && token.startsWith(ADAPTER_CREDENTIAL_PREFIX)) {
      const registration = await identity.authenticate.adapterOnly(token);
      if (request.headers[PLATFORM_USER_HEADER] === undefined) return registration.id;
    } else {
      // A request without a valid credential gets 401, as on each other route.
      await authenticate(identity.authenticate, origins, request, reply);
    }
    throw new ZelkovaError('permission_denied', 'The outbox takes only the credential of a chat service adapter, without a platform user.', {
      reason: 'adapter_required',
    });
  };

  // Each /v1 route finds the caller and checks the origin before Fastify reads the body.
  api.addHook('onRequest', async (request, reply) => {
    if (OUTBOX_ROUTE_URLS.has(request.routeOptions.url ?? '')) {
      outboxAdapters.set(request, await authenticateOutbox(request, reply));
      return;
    }
    // An upload code comes with no other credential. The browser module checks the code
    // here, before the body, and the PUT handler uses it up.
    const code = request.headers[UPLOAD_CODE_HEADER];
    if (code !== undefined && UPLOAD_CODE_ROUTES.has(`${request.method} ${request.routeOptions.url ?? ''}`)) {
      if (typeof code !== 'string' || request.headers.authorization !== undefined) {
        throw new ZelkovaError('unauthenticated', 'Send the upload code alone, with no other credential.', { reason: 'upload_code' });
      }
      const { name } = parse(browserConnectionParams, request.params, 'path');
      await access.scope(() => browserOf().get({ uploadCode: code }, name));
      uploadCodes.set(request, code);
      return;
    }
    try {
      options.setCaller(request, await authenticate(identity.authenticate, origins, request, reply));
    } catch (error) {
      // On the chat endpoint, a platform user without a link is not an error: the chat session manager answers it.
      const notLinked = error instanceof ZelkovaError && error.code === 'unauthenticated' && error.details?.['reason'] === 'not_linked';
      if (!notLinked || chat == null || request.routeOptions.url !== CHAT_ROUTE_URL) throw error;
      const token = bearerTokenOf(request.headers.authorization ?? '');
      const platformUserId = request.headers[PLATFORM_USER_HEADER];
      if (token === null || typeof platformUserId !== 'string') throw error;
      const registration = await identity.authenticate.adapterOnly(token);
      unlinked.set(request, { adapterId: registration.id, platformUserId });
    }
  });

  const route = <R extends ApiRoute>(key: R, handler: Handler<R>): void => {
    const [method, url] = key.split(' ') as [Method, string];
    api.route({
      method,
      url,
      handler: async (request, reply) => {
        const caller = options.callerOf(request);
        if (caller === undefined) throw new ZelkovaError('internal', 'The request has no caller after authentication.');
        // The module call runs inside one permission cache scope.
        return access.scope(() => handler({ request, reply, caller }));
      },
    });
  };

  route('GET /workflows', async ({ caller }) => ({ items: await router.startable(caller) }));

  // The description lists only the routes and the workflows that the caller may use.
  const openApiOf = createOpenApiCache();
  route('GET /openapi.json', async ({ caller }) => {
    const { permissions } = await access.explain(caller);
    const routes = routesFor(caller.via.kind, new Set(permissions));
    return openApiOf(routes, await router.startable(caller));
  });

  route('POST /workflows/:name/runs', async ({ request, reply, caller }) => {
    const { name } = parse(workflowParams, request.params, 'path');
    const body = parse(startBody, request.body, 'body');
    const key = idempotencyKeyOf(request);
    const internal: InternalRequest = {
      requestId: options.requestIdOf(request),
      receivedAt: clock.now().toISOString(),
      trigger: 'api',
      caller,
      workflow: name,
      input: body.input,
      ...(key !== undefined ? { idempotencyKey: key } : {}),
    };
    const { run, created } = await router.submit(internal);
    reply.code(created ? 202 : 200).header('location', `/v1/runs/${encodeURIComponent(run.id)}`);
    return run;
  });

  route('GET /runs', async ({ request, caller }) => {
    const query = parse(listRunsQuery, request.query, 'query');
    return runs.list(caller, {
      ...(query.workflow !== undefined ? { workflow: query.workflow } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.waiting !== undefined ? { waiting: query.waiting } : {}),
      ...(query.all === 'true' ? { all: true } : {}),
      ...(query.account !== undefined ? { account: query.account } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
  });

  route('GET /runs/:id', async ({ request, caller }) => {
    const { id } = parse(runParams, request.params, 'path');
    const { wait, status } = parse(getRunQuery, request.query, 'query');
    const runId = id as RunId;
    if (wait === undefined || wait === 0 || draining.aborted) return runs.get(caller, runId);
    const ms = Math.min(wait, MAX_WAIT_SECONDS) * 1_000;
    // A shutdown ends the long poll at once with the current state of the run.
    let stop!: () => void;
    const stopped = new Promise<'drained'>((resolve) => {
      stop = () => resolve('drained');
    });
    draining.addEventListener('abort', stop, { once: true });
    try {
      const result = await Promise.race([runs.settle(caller, runId, ms, status), stopped]);
      return result === 'drained' ? runs.get(caller, runId) : result;
    } finally {
      draining.removeEventListener('abort', stop);
    }
  });

  route('GET /runs/:id/logs', async ({ request, caller }) => {
    const { id } = parse(runParams, request.params, 'path');
    const query = parse(listRunLogsQuery, request.query, 'query');
    // The logger's query applies the read rule of a run: the starter, or an administrator
    // with zelkova:runs-all in a session. Each other caller gets not_found, as GET /v1/runs/{id} does.
    return logger.query(caller, {
      runId: id as RunId,
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
  });

  route('GET /runs/:id/steps', async ({ request, caller }) => {
    const { id } = parse(runParams, request.params, 'path');
    // runs.steps gives the steps to the starter and to an administrator in a session. Each
    // other caller gets not_found, also a caller who may answer the wait of the run.
    return { items: await runs.steps(caller, id as RunId) };
  });

  route('POST /runs/:id/answer', async ({ request, caller }) => {
    const { id } = parse(runParams, request.params, 'path');
    const body = parse(answerBody, request.body, 'body');
    return runs.answer(caller, id as RunId, { waitId: body.waitId as WaitId, value: body.value });
  });

  route('POST /runs/:id/cancel', async ({ request, caller }) => {
    const { id } = parse(runParams, request.params, 'path');
    const { reason } = parse(cancelBody, request.body, 'body');
    return runs.cancel(caller, id as RunId, reason);
  });

  route('GET /me', async ({ caller }) => {
    return {
      account: await identity.accounts.get(caller.accountId),
      via: caller.via.kind,
      access: await access.explain(caller),
      console: { links: options.consoleLinks, linkProviders: identity.links.providers() },
    };
  });

  // The grant routes need a session, so an OAuth client cannot read or revoke a grant.
  route('GET /me/grants', async ({ caller }) => {
    requireSession(caller);
    return { items: await identity.grants.list(caller, caller.accountId) };
  });

  route('DELETE /me/grants/:id', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(grantParams, request.params, 'path');
    await identity.grants.revoke(caller, id as GrantId);
    reply.code(204);
    return null;
  });

  // The link page of the console calls the two challenge routes. Identity refuses a caller without a session.
  route('GET /me/link-challenges/:token', async ({ request, caller }) => {
    const { token } = parse(linkTokenParams, request.params, 'path');
    return identity.links.challenge(caller, token);
  });

  route('POST /me/link-challenges/:token/confirm', async ({ request, caller }) => {
    const { token } = parse(linkTokenParams, request.params, 'path');
    return identity.links.confirmOnWeb(caller, token);
  });

  route('GET /me/links', async ({ caller }) => ({ items: await identity.links.list(caller, caller.accountId) }));

  // The link with the sign-in of a channel account. Identity refuses a caller without a session.
  route('POST /me/links', async ({ request, caller }) => {
    const { provider } = parse(startLinkBody, request.body, 'body');
    return identity.links.startFromWeb(caller, provider);
  });

  route('POST /me/links/callback', async ({ request, caller }) => {
    const { state, code } = parse(completeLinkBody, request.body, 'body');
    return identity.links.completeFromWeb(caller, state, code);
  });

  route('DELETE /me/links/:id', async ({ request, reply, caller }) => {
    const { id } = parse(linkParams, request.params, 'path');
    await identity.links.remove(caller, id as LinkId);
    reply.code(204);
    return null;
  });

  route('GET /admin/logs', async ({ request, caller }) => {
    // The endpoint needs a session. The logger's query applies the other read rules.
    requireSession(caller);
    const query = parse(listLogsQuery, request.query, 'query');
    return logger.query(caller, {
      ...(query.kind !== undefined ? { kind: query.kind as LogKind[] } : {}),
      ...(query.account !== undefined ? { accountId: query.account as AccountId } : {}),
      ...(query.run !== undefined ? { runId: query.run as RunId } : {}),
      ...(query.workflow !== undefined ? { workflow: query.workflow } : {}),
      ...(query.since !== undefined ? { since: query.since } : {}),
      ...(query.until !== undefined ? { until: query.until } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
  });

  const secretsAdmin = async (caller: Caller): Promise<void> => {
    requireSession(caller);
    await access.require(caller, [SECRETS_PERMISSION], { attempt: 'admin:secrets' });
  };
  route('GET /admin/secrets', async ({ caller }) => {
    await secretsAdmin(caller);
    return { items: await store.secrets.list(), store: store.secretStoreStatus() };
  });

  route('POST /admin/secrets/reload', async ({ caller }) => {
    await secretsAdmin(caller);
    return { changed: await store.secrets.reload(caller.accountId) };
  });

  route('PUT /admin/secrets/:name', async ({ request, reply, caller }) => {
    await secretsAdmin(caller);
    const { name } = parse(secretParams, request.params, 'path');
    const body = parse(secretBody, request.body, 'body');
    if ((body.ref === undefined) === (body.value === undefined)) {
      throw new ZelkovaError('invalid_input', 'Send either "ref" or "value", not both and not neither.', { field: 'body' });
    }
    // The store refuses a `value` for a store outside Zelkova, and a `ref` for the `database` store.
    const source = body.value !== undefined ? { value: body.value } : { ref: body.ref as string };
    await store.secrets.put(name, source, caller.accountId);
    reply.code(204);
    return null;
  });

  route('DELETE /admin/secrets/:name', async ({ request, reply, caller }) => {
    await secretsAdmin(caller);
    const { name } = parse(secretParams, request.params, 'path');
    await store.secrets.delete(name, caller.accountId);
    reply.code(204);
    return null;
  });

  route('GET /admin/system', async ({ caller }) => {
    requireSession(caller);
    // Any administrator may read it. The body holds the ID of the master key provider, and no key or key reference.
    await access.requireAdministrator(caller, { attempt: 'admin:system' });
    const { masterKeyProvider, lastMigration } = await store.info();
    // runs.stats needs zelkova:runs-all. Without it, the page shows the rest, and the route writes no access.denied entry.
    const stats = (await access.effectivePermissions(caller)).has(RUNS_ALL) ? await runs.stats(caller) : null;
    return { masterKeyProvider, lastMigration, stats };
  });

  // The account routes need a session. The admin methods of identity check each other permission.
  const adminAccount = (account: Account): AdminAccount => {
    const defined = access.roles();
    return { ...account, unknownRoles: account.appRoles.filter((role) => !defined.has(role)) };
  };

  /** Each account that holds the role, from each page of `listAccounts`. */
  const holdersOf = async (caller: Caller, role: string): Promise<RoleHolder[]> => {
    const holders: RoleHolder[] = [];
    let cursor: string | undefined;
    do {
      const page = await identity.admin.listAccounts(caller, {
        role,
        limit: API_LIST_LIMIT_MAX,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const a of page.items) holders.push({ id: a.id, kind: a.kind, displayName: a.displayName, email: a.email, status: a.status });
      cursor = page.next;
    } while (cursor !== undefined);
    return holders;
  };

  route('GET /admin/accounts', async ({ request, caller }) => {
    requireSession(caller);
    const query = parse(listAccountsQuery, request.query, 'query');
    const page = await identity.admin.listAccounts(caller, query);
    const items = page.items.map((account) => ({ ...adminAccount(account), factors: account.factors }));
    return { items, ...(page.next !== undefined ? { next: page.next } : {}) };
  });

  route('POST /admin/accounts', async ({ request, reply, caller }) => {
    requireSession(caller);
    const body = parse(inviteBody, request.body, 'body');
    const { account, inviteUrl } = await identity.admin.invite(caller, body);
    reply.code(201);
    return { account: adminAccount(account), inviteUrl };
  });

  route('POST /admin/accounts/:id/suspend', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(accountParams, request.params, 'path');
    const { reason } = parse(suspendBody, request.body, 'body');
    await identity.admin.suspend(caller, id as AccountId, reason);
    reply.code(204);
    return null;
  });

  route('POST /admin/accounts/:id/reactivate', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(accountParams, request.params, 'path');
    await identity.admin.reactivate(caller, id as AccountId);
    reply.code(204);
    return null;
  });

  route('POST /admin/accounts/:id/invitation', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(accountParams, request.params, 'path');
    return identity.admin.reissueInvite(caller, id as AccountId);
  });

  route('POST /admin/service-accounts', async ({ request, reply, caller }) => {
    requireSession(caller);
    const body = parse(createServiceAccountBody, request.body, 'body');
    const account = await identity.admin.createServiceAccount(caller, body);
    reply.code(201);
    return adminAccount(account);
  });

  route('GET /admin/accounts/:id/credentials', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(accountParams, request.params, 'path');
    return { items: await identity.admin.listServiceCredentials(caller, id as AccountId) };
  });

  route('POST /admin/accounts/:id/credentials', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(accountParams, request.params, 'path');
    const credential = await identity.admin.issueServiceCredential(caller, id as AccountId);
    reply.code(201);
    return credential;
  });

  route('DELETE /admin/credentials/:id', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(credentialParams, request.params, 'path');
    await identity.admin.revokeServiceCredential(caller, id as ServiceCredentialId);
    reply.code(204);
    return null;
  });

  // Identity lets a person read and remove their own links. The admin routes need zelkova:accounts, also for the own account.
  const linksAdmin = async (caller: Caller): Promise<void> => {
    requireSession(caller);
    await access.require(caller, [ACCOUNTS_PERMISSION], { attempt: 'admin:links' });
  };

  route('GET /admin/accounts/:id/links', async ({ request, caller }) => {
    await linksAdmin(caller);
    const { id } = parse(accountParams, request.params, 'path');
    return { items: await identity.links.list(caller, id as AccountId) };
  });

  route('DELETE /admin/links/:id', async ({ request, reply, caller }) => {
    await linksAdmin(caller);
    const { id } = parse(linkParams, request.params, 'path');
    await identity.links.remove(caller, id as LinkId);
    reply.code(204);
    return null;
  });

  route('GET /admin/link-blocks', async ({ request, caller }) => {
    await linksAdmin(caller);
    const query = parse(listLinkBlocksQuery, request.query, 'query');
    return identity.links.listBlocks(caller, query);
  });

  route('DELETE /admin/link-blocks', async ({ request, reply, caller }) => {
    await linksAdmin(caller);
    const chatAccount = parse(linkBlockQuery, request.query, 'query');
    await identity.links.unblock(caller, chatAccount);
    reply.code(204);
    return null;
  });

  route('PUT /admin/accounts/:id/roles/:role', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id, role } = parse(accountRoleParams, request.params, 'path');
    await identity.admin.assignRole(caller, id as AccountId, role);
    reply.code(204);
    return null;
  });

  route('DELETE /admin/accounts/:id/roles/:role', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id, role } = parse(accountRoleParams, request.params, 'path');
    await identity.admin.removeRole(caller, id as AccountId, role);
    reply.code(204);
    return null;
  });

  route('PUT /admin/accounts/:id/system-role', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(accountParams, request.params, 'path');
    const { role } = parse(systemRoleBody, request.body, 'body');
    await identity.admin.setSystemRole(caller, id as AccountId, role);
    reply.code(204);
    return null;
  });

  route('GET /admin/roles', async ({ caller }) => {
    requireSession(caller);
    // The roles file has no module method that checks a permission, so the server checks zelkova:roles.
    // listAccounts then checks zelkova:accounts for the holders of each role.
    await access.require(caller, [ROLES_PERMISSION], { attempt: 'admin:roles' });
    const roles = [...access.roles()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const items = [];
    for (const [name, definition] of roles) {
      items.push({
        name,
        description: descriptionOf(definition),
        permissions: [...grantsOf(definition)],
        accounts: await holdersOf(caller, name),
      });
    }
    return { items };
  });

  route('GET /admin/contexts', async ({ caller }) => {
    requireSession(caller);
    // Any administrator may read the contexts: a caller with at least one zelkova: permission.
    await access.requireAdministrator(caller, { attempt: 'admin:contexts' });
    return tools != null ? tools.describe() : { contexts: [], tools: [] };
  });

  // The model routes need a session and zelkova:models. llm.admin.setAllowed checks both again.
  route('GET /admin/models', async ({ caller }) => {
    requireSession(caller);
    await access.require(caller, [MODELS_PERMISSION], { attempt: 'admin:models' });
    return { items: llm !== undefined && llm !== null ? await llm.models() : [] };
  });

  route('PUT /admin/models/:name', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { name } = parse(modelParams, request.params, 'path');
    const { allowed } = parse(modelBody, request.body, 'body');
    if (llm === undefined || llm === null) {
      await access.require(caller, [MODELS_PERMISSION], { attempt: 'admin:models' });
      throw new ZelkovaError('not_found', `The model "${name}" is not registered.`, { model: name });
    }
    await llm.admin.setAllowed(caller, name, allowed);
    reply.code(204);
    return null;
  });

  // The budget and usage routes need a session and zelkova:models. The admin methods of the LLM provider check both again.
  // An application without models has no LLM provider, so it has no budget and no usage.
  const modelsAdmin = async (caller: Caller): Promise<void> => {
    requireSession(caller);
    await access.require(caller, [MODELS_PERMISSION], { attempt: 'admin:models' });
  };

  route('GET /admin/budgets', async ({ caller }) => {
    await modelsAdmin(caller);
    return { items: llm != null ? await llm.admin.budgets(caller) : [] };
  });

  route('GET /admin/budgets/:scope/:target', async ({ request, caller }) => {
    await modelsAdmin(caller);
    const { scope, target } = parse(budgetParams, request.params, 'path');
    const budget = llm != null ? (await llm.admin.budgets(caller)).find((item) => item.scope === scope && item.target === target) : undefined;
    if (budget === undefined) throw new ZelkovaError('not_found', `No ${scope} budget exists for "${target}".`, { scope, target });
    return budget;
  });

  route('PUT /admin/budgets/:scope/:target', async ({ request, reply, caller }) => {
    await modelsAdmin(caller);
    const { scope, target } = parse(budgetParams, request.params, 'path');
    const { limitUsd } = parse(budgetBody, request.body, 'body');
    if (llm == null) throw new ZelkovaError('not_found', 'The application has no models, so it takes no budget.', { scope, target });
    await llm.admin.setBudget(caller, { scope, target, limitUsd });
    reply.code(204);
    return null;
  });

  route('DELETE /admin/budgets/:scope/:target', async ({ request, reply, caller }) => {
    await modelsAdmin(caller);
    const { scope, target } = parse(budgetParams, request.params, 'path');
    if (llm != null) await llm.admin.setBudget(caller, { scope, target, limitUsd: null });
    reply.code(204);
    return null;
  });

  route('GET /admin/usage', async ({ request, caller }) => {
    await modelsAdmin(caller);
    const query = parse(usageQuery, request.query, 'query');
    const month = query.month ?? clock.now().toISOString().slice(0, 7);
    const groupBy = query.groupBy ?? 'account';
    if (llm == null) {
      usageMonth(month, clock.now());
      return { month, groupBy, items: [] };
    }
    return { month, groupBy, items: await llm.admin.usage(caller, { month, groupBy }) };
  });

  // The adapter routes need a session. The admin methods of identity check zelkova:adapters.
  route('GET /admin/adapters', async ({ caller }) => {
    requireSession(caller);
    return { items: await identity.admin.listAdapters(caller), inProcess: chatAdapters?.() ?? [] };
  });

  route('POST /admin/adapters', async ({ request, reply, caller }) => {
    requireSession(caller);
    const body = parse(registerAdapterBody, request.body, 'body');
    const registered = await identity.admin.registerAdapter(caller, body);
    reply.code(201);
    return registered;
  });

  route('POST /admin/adapters/:id/rotate', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(adapterParams, request.params, 'path');
    return identity.admin.rotateAdapterCredential(caller, id as AdapterRegistrationId);
  });

  route('DELETE /admin/adapters/:id', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(adapterParams, request.params, 'path');
    await identity.admin.revokeAdapter(caller, id as AdapterRegistrationId);
    reply.code(204);
    return null;
  });

  route('GET /admin/connections', async ({ caller }) => {
    requireSession(caller);
    // access.connections() checks no permission, so the server checks zelkova:adapters.
    await access.require(caller, [ADAPTERS_PERMISSION], { attempt: 'admin:connections' });
    const models = llm !== undefined && llm !== null ? await llm.models() : [];
    return {
      items: access.connections(),
      models: models.map(({ name, kind, available, lastErrorCode, lastErrorAt }) => ({
        name,
        kind,
        status: available ? 'available' : 'unavailable',
        lastErrorCode,
        lastErrorAt,
      })),
    };
  });

  // The schedule routes need a session. The admin methods of the scheduler check zelkova:schedules.
  const schedulerOf = (): NonNullable<typeof schedules> => {
    if (schedules == null) throw new ZelkovaError('not_found', 'This instance has no scheduler.');
    return schedules;
  };

  route('GET /admin/schedules', async ({ caller }) => {
    requireSession(caller);
    return { items: await schedulerOf().list(caller) };
  });

  route('GET /admin/schedules/workflows', async ({ caller }) => {
    requireSession(caller);
    return { items: await schedulerOf().workflows(caller) };
  });

  route('POST /admin/schedules', async ({ request, reply, caller }) => {
    requireSession(caller);
    const body = parse(createScheduleBody, request.body, 'body') as ScheduleInput;
    const schedule = await schedulerOf().create(caller, body);
    reply.code(201);
    return schedule;
  });

  route('GET /admin/schedules/:id', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(scheduleParams, request.params, 'path');
    return schedulerOf().get(caller, id as ScheduleId);
  });

  route('PATCH /admin/schedules/:id', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(scheduleParams, request.params, 'path');
    const body = parse(updateScheduleBody, request.body, 'body') as Partial<ScheduleInput>;
    return schedulerOf().update(caller, id as ScheduleId, body);
  });

  route('DELETE /admin/schedules/:id', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { id } = parse(scheduleParams, request.params, 'path');
    await schedulerOf().remove(caller, id as ScheduleId);
    reply.code(204);
    return null;
  });

  route('POST /admin/schedules/:id/fire', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(scheduleParams, request.params, 'path');
    return schedulerOf().fireNow(caller, id as ScheduleId);
  });

  route('GET /admin/schedules/:id/firings', async ({ request, caller }) => {
    requireSession(caller);
    const { id } = parse(scheduleParams, request.params, 'path');
    const { cursor } = parse(listFiringsQuery, request.query, 'query');
    return schedulerOf().firings(caller, id as ScheduleId, cursor);
  });

  // Milestone 7: the browser connections. The browser module checks the owner, zelkova:adapters and the session.
  const browserOf = (): NonNullable<typeof browser> => {
    if (browser == null) throw new ZelkovaError('not_found', 'This instance has no browser module.');
    return browser;
  };

  /** A route that takes an upload code in place of a caller. */
  const codeRoute = <R extends 'GET /browser-connections/:name' | 'PUT /browser-connections/:name/session'>(
    key: R,
    handler: (context: { request: FastifyRequest; who: Caller | UploadCode }) => Promise<ApiResponses[R]>,
  ): void => {
    const [method, url] = key.split(' ') as [Method, string];
    api.route({
      method,
      url,
      handler: async (request) => {
        const code = uploadCodes.get(request);
        const who = code !== undefined ? { uploadCode: code } : options.callerOf(request);
        if (who === undefined) throw new ZelkovaError('internal', 'The request has no caller after authentication.');
        return access.scope(() => handler({ request, who }));
      },
    });
  };

  route('GET /browser-connections', async ({ caller }) => ({ items: await browserOf().list(caller) }));

  codeRoute('GET /browser-connections/:name', async ({ request, who }) => {
    const { name } = parse(browserConnectionParams, request.params, 'path');
    return browserOf().get(who, name);
  });

  route('PATCH /browser-connections/:name', async ({ request, caller }) => {
    requireSession(caller);
    const { name } = parse(browserConnectionParams, request.params, 'path');
    const body = parse(patchBrowserConnectionBody, request.body, 'body');
    const changes = {
      ...(body.owner !== undefined ? { owner: body.owner as AccountId | null } : {}),
      ...(body.check !== undefined ? { check: body.check } : {}),
    };
    return browserOf().update(caller, name, changes);
  });

  codeRoute('PUT /browser-connections/:name/session', async ({ request, who }) => {
    const { name } = parse(browserConnectionParams, request.params, 'path');
    // The parse gives only the form. The browser module checks the state again.
    parse(storageStateBody, request.body, 'body');
    return browserOf().upload(who, name, request.body as Parameters<NonNullable<typeof browser>['upload']>[2]);
  });

  route('DELETE /browser-connections/:name/session', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { name } = parse(browserConnectionParams, request.params, 'path');
    await browserOf().logOut(caller, name);
    reply.code(204);
    return null;
  });

  route('POST /browser-connections/:name/upload-codes', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { name } = parse(browserConnectionParams, request.params, 'path');
    const code = await browserOf().createUploadCode(caller, name);
    reply.code(201);
    return code;
  });

  route('POST /browser-connections/:name/session-file-keys', async ({ request, reply, caller }) => {
    requireSession(caller);
    const { name } = parse(browserConnectionParams, request.params, 'path');
    const key = await browserOf().createSessionFileKey(caller, name);
    reply.code(201);
    return key;
  });

  route('PUT /browser-connections/:name/session-file', async ({ request, caller }) => {
    requireSession(caller);
    const { name } = parse(browserConnectionParams, request.params, 'path');
    // The parse gives only the form. The browser module checks the file again.
    parse(sessionFileBody, request.body, 'body');
    return browserOf().uploadSessionFile(caller, name, request.body);
  });

  // The login view (#417): a WebSocket. Each binary message to the console is one JPEG
  // frame. Each text message is a `LoginViewMessage` to the console, or a
  // `LoginViewInput` from it. No CORS rule protects a WebSocket, so the route checks the
  // Origin header itself, before the upgrade.
  api.route({
    method: 'GET',
    url: LOGIN_VIEW_ROUTE,
    websocket: true,
    preValidation: async (request) => {
      const caller = options.callerOf(request);
      if (caller === undefined) throw new ZelkovaError('internal', 'The request has no caller after authentication.');
      requireOrigin(origins, request);
      requireSession(caller);
      const { name } = parse(browserConnectionParams, request.params, 'path');
      parse(loginViewQuery, request.query, 'query');
      await access.scope(() => browserOf().get(caller, name));
    },
    handler: async (socket, request) => {
      const caller = options.callerOf(request)!;
      const { name } = parse(browserConnectionParams, request.params, 'path');
      const viewport = parse(loginViewQuery, request.query, 'query');
      const send = (message: LoginViewMessage): void => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      };
      const left = new AbortController();
      socket.once('close', () => left.abort());
      // The session can end while the view is open (#822). This read sends no new cookie.
      const headers = webHeaders(request);
      const signedIn = async (): Promise<boolean> => (await identity.authenticate.session(headers))?.accountId === caller.accountId;
      let view: LoginView;
      try {
        view = await access.scope(() => browserOf().openLoginView(caller, name, viewport, left.signal, signedIn));
      } catch (error) {
        const busy = error instanceof ZelkovaError && error.details?.['reason'] === 'busy';
        send(busy ? { type: 'busy', by: String(error.details?.['by']) } : { type: 'closed', reason: 'error' });
        socket.close();
        return;
      }
      // The person left the page while the view opened.
      if (left.signal.aborted) {
        await view.close();
        return;
      }
      socket.once('close', () => void view.close());
      send({ type: 'ready', ...loginViewport(viewport) });
      view.onFrame((jpeg) => {
        // A slow connection skips frames. The next frame shows the newest screen.
        if (socket.readyState === socket.OPEN && socket.bufferedAmount < LOGIN_VIEW_BUFFER_BYTES) socket.send(jpeg, { binary: true });
      });
      // The URL bar, the Back and Forward buttons and the scrollbars of the console (#885).
      view.onUpdate(send);
      view.onState((state) => {
        send(state.kind === 'saved' ? { type: 'saved' } : { type: 'closed', reason: state.reason });
        socket.close();
      });
      socket.on('message', (data, binary) => {
        if (binary) return;
        let event: unknown;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return;
        }
        const parsed = loginViewInput.safeParse(event);
        // A page that closed during an input ends the view through its own state.
        // A copy gets the `copied` answer. No log holds its text (#910).
        if (parsed.success)
          view
            .input(parsed.data)
            .then((reply) => reply !== undefined && send(reply))
            .catch(() => {});
      });
    },
  });

  // The chat endpoint takes chat service adapters and session callers. A platform user without a
  // link goes to handleUnlinked. Each other caller gets permission_denied.
  api.route({
    method: 'POST',
    url: '/threads/:thread/messages',
    handler: async (request): Promise<ApiResponses['POST /threads/:thread/messages']> => {
      const { thread } = parse(threadParams, request.params, 'path');
      const message = parse(incomingMessageBody, request.body, 'body') as IncomingMessage;
      if (chat == null) throw new ZelkovaError('not_found', 'This instance has no chat session manager.');
      const pending = unlinked.get(request);
      if (pending !== undefined) return chat.handleUnlinked({ adapterId: pending.adapterId, thread }, pending.platformUserId, message);
      const caller = options.callerOf(request);
      if (caller === undefined) throw new ZelkovaError('internal', 'The request has no caller after authentication.');
      let ref: ThreadRef;
      if (caller.via.kind === 'adapter') ref = { adapterId: caller.via.adapterId, thread };
      else if (caller.via.kind === 'session') ref = { adapterId: null, thread };
      else {
        throw new ZelkovaError('permission_denied', 'Only a chat service adapter or a session caller can use the chat endpoint.', {
          reason: 'chat_caller',
        });
      }
      return access.scope(() => chat.handle(caller, ref, message));
    },
  });

  const outboxAdapterOf = (request: FastifyRequest): AdapterRegistrationId => {
    const adapterId = outboxAdapters.get(request);
    if (adapterId === undefined) throw new ZelkovaError('internal', 'The outbox request has no adapter after authentication.');
    return adapterId;
  };

  // The outbox of a chat service adapter: one long poll for all its threads.
  api.route({
    method: 'GET',
    url: '/adapter/outbox',
    handler: async (request): Promise<{ items: OutboxItem[]; cursor: string | null }> => {
      const { after, wait, kinds } = parse(outboxQuery, request.query, 'query');
      if (chat == null) throw new ZelkovaError('not_found', 'This instance has no chat session manager.');
      const adapterId = outboxAdapterOf(request);
      const cursor = after ?? null;
      // An unknown kind is ignored, so a newer adapter works with this instance.
      const options = { notices: kinds?.split(',').includes('notice') === true };
      const ms = draining.aborted ? 0 : Math.min(wait ?? 0, MAX_WAIT_SECONDS) * 1_000;
      if (ms === 0) return chat.outbox(adapterId, cursor, 0, options);
      // A shutdown ends the long poll at once with the items that wait now.
      let stop!: () => void;
      const stopped = new Promise<'drained'>((resolve) => {
        stop = () => resolve('drained');
      });
      draining.addEventListener('abort', stop, { once: true });
      try {
        const result = await Promise.race([chat.outbox(adapterId, cursor, ms, options), stopped]);
        return result === 'drained' ? chat.outbox(adapterId, cursor, 0, options) : result;
      } finally {
        draining.removeEventListener('abort', stop);
      }
    },
  });

  api.route({
    method: 'POST',
    url: '/adapter/outbox/ack',
    handler: async (request, reply): Promise<null> => {
      const { upTo } = parse(ackBody, request.body, 'body');
      if (chat == null) throw new ZelkovaError('not_found', 'This instance has no chat session manager.');
      await chat.ack(outboxAdapterOf(request), upTo);
      reply.code(204);
      return null;
    },
  });
}
