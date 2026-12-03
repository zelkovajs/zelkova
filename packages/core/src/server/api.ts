import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { NAME_PATTERN, ZelkovaError } from '../contracts/index.js';
import type {
  Account,
  AccountId,
  AdminAccount,
  AdminAccountPage,
  Caller,
  ClientGrantList,
  Clock,
  GrantId,
  InternalRequest,
  InvitedAccount,
  LogKind,
  LogPage,
  Me,
  ModelList,
  ReissuedInvitation,
  RequestId,
  RoleHolder,
  RoleList,
  RunId,
  RunPage,
  RunView,
  StartableWorkflowList,
  StepList,
  WaitId,
} from '../contracts/index.js';
import { descriptionOf, grantsOf } from '../access/index.js';
import { ROLES_PERMISSION } from '../identity/index.js';
import { MODELS_PERMISSION } from '../llm/index.js';
import { LOG_KINDS } from '../logger/index.js';
import { RUN_STATUSES } from '../runtime/index.js';
import type { RunStatus } from '../runtime/index.js';
import type { SecretInfo } from '../store/index.js';

import { authenticate, requireSession } from './authenticate.js';
import type { ConsoleLink } from './settings.js';
import type { ServerModules } from './types.js';

/** The longest `?wait=` of `GET /v1/runs/{id}`, in seconds. A larger value counts as this one. */
export const MAX_WAIT_SECONDS = 30;
/** The largest `limit` of a `/v1` list. */
export const API_LIST_LIMIT_MAX = 200;
/** The permission of the secrets endpoints. */
export const SECRETS_PERMISSION = 'zelkova:secrets' as const;

export interface ApiOptions {
  modules: ServerModules;
  origins: ReadonlySet<string>;
  /** The links of `console.links`. `GET /v1/me` returns them, and the console shows them in its header. */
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
  'GET /admin/logs': LogPage;
  'GET /admin/secrets': { items: SecretInfo[] };
  'PUT /admin/secrets/:name': null;
  'DELETE /admin/secrets/:name': null;
  'GET /admin/accounts': AdminAccountPage;
  'POST /admin/accounts': InvitedAccount;
  'POST /admin/accounts/:id/suspend': null;
  'POST /admin/accounts/:id/reactivate': null;
  'POST /admin/accounts/:id/invitation': ReissuedInvitation;
  'PUT /admin/accounts/:id/roles/:role': null;
  'DELETE /admin/accounts/:id/roles/:role': null;
  'GET /admin/roles': RoleList;
  'GET /admin/models': ModelList;
  'PUT /admin/models/:name': null;
}

type ApiRoute = keyof ApiResponses;
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

type Handler<R extends ApiRoute> = (context: { request: FastifyRequest; reply: FastifyReply; caller: Caller }) => Promise<ApiResponses[R]>;

/**
 * Parses one part of the request against its schema. Step 5 of "Handling a web request".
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

/** An `Idempotency-Key` holds 1 to 255 printable ASCII characters. */
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/;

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

const runParams = z.object({ id: z.string().min(1).max(128) });
const workflowParams = z.object({ name: z.string().regex(NAME_PATTERN) });
const startBody = z.object({ input: z.unknown() }).strict();
// runs.answer checks the value against the schema of the wait, and runs.cancel checks the reason.
const answerBody = z.object({ waitId: z.string().min(1).max(128), value: z.unknown() }).strict();
const cancelBody = z.object({ reason: z.string().optional() }).strict();
const runStatus = z.enum(RUN_STATUSES as readonly [RunStatus, ...RunStatus[]]);
/** `status` is the status that the client knows. With it, `?wait` ends when the status differs. */
const getRunQuery = z.object({ wait: z.coerce.number().min(0).optional(), status: runStatus.optional() });
const listRunsQuery = z.object({
  workflow: z.string().regex(NAME_PATTERN).optional(),
  status: runStatus.optional(),
  waiting: z.literal('mine').optional(),
  all: z.enum(['true', 'false']).optional(),
  account: z.string().min(1).max(128).optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(API_LIST_LIMIT_MAX).optional(),
});
/** `kind` comes as one value, as values with commas between them, or as a repeated parameter. */
const logKinds = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => (Array.isArray(value) ? value : [value]).flatMap((item) => item.split(',')).filter((item) => item !== ''))
  .pipe(z.array(z.enum(LOG_KINDS)).min(1).max(LOG_KINDS.length));
const isoTime = z.string().min(1).max(64).refine((value) => !Number.isNaN(new Date(value).getTime()), 'Not a valid ISO 8601 time.');
const listLogsQuery = z.object({
  kind: logKinds.optional(),
  account: z.string().min(1).max(128).optional(),
  run: z.string().min(1).max(128).optional(),
  since: isoTime.optional(),
  until: isoTime.optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(API_LIST_LIMIT_MAX).optional(),
});
/** `GET /v1/runs/{id}/logs` pages the entries of one run. The path gives the run, so the query takes no filter. */
const listRunLogsQuery = listLogsQuery.pick({ cursor: true, limit: true });
const secretParams = z.object({ name: z.string().min(1).max(256) });
// The API refuses the kind 'internal'. Modules create those secrets for their own use.
const secretBody = z.object({ kind: z.enum(['connection', 'model', 'adapter']), value: z.string().min(1) }).strict();
// The admin methods of identity check each value again. The schemas only give the form.
const accountParams = z.object({ id: z.string().min(1).max(128) });
const accountRoleParams = accountParams.extend({ role: z.string().min(1).max(256) });
const listAccountsQuery = z.object({
  status: z.enum(['invited', 'active', 'suspended']).optional(),
  kind: z.enum(['person', 'service']).optional(),
  role: z.string().min(1).max(256).optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(API_LIST_LIMIT_MAX).optional(),
});
const inviteBody = z
  .object({
    email: z.string().min(1).max(320),
    displayName: z.string().min(1).max(256),
    systemRole: z.enum(['owner', 'admin', 'member']).optional(),
    appRoles: z.array(z.string().min(1).max(256)).max(100).optional(),
  })
  .strict();
const suspendBody = z.object({ reason: z.string().min(1) }).strict();
const grantParams = z.object({ id: z.string().min(1).max(128) });
const modelParams = z.object({ name: z.string().min(1).max(64) });
const modelBody = z.object({ allowed: z.boolean() }).strict();

/** Registers the `/v1` routes of milestones 1 and 2. */
export function registerApi(api: FastifyInstance, options: ApiOptions): void {
  const { modules, origins, clock, draining } = options;
  const { identity, access, router, runs, logger, store, llm } = modules;

  // Step 3 and 4: each /v1 route authenticates before Fastify reads the body.
  api.addHook('onRequest', async (request, reply) => {
    options.setCaller(request, await authenticate(identity.authenticate, origins, request, reply));
  });

  const route = <R extends ApiRoute>(key: R, handler: Handler<R>): void => {
    const [method, url] = key.split(' ') as [Method, string];
    api.route({
      method,
      url,
      handler: async (request, reply) => {
        const caller = options.callerOf(request);
        if (caller === undefined) throw new ZelkovaError('internal', 'The request has no caller after authentication.');
        // Step 6: the module call runs inside one permission cache scope.
        return access.scope(() => handler({ request, reply, caller }));
      },
    });
  };

  route('GET /workflows', async ({ caller }) => ({ items: await router.startable(caller) }));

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
      console: { links: options.consoleLinks },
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

  route('GET /admin/logs', async ({ request, caller }) => {
    // The endpoint needs a session. The logger's query applies the other read rules.
    requireSession(caller);
    const query = parse(listLogsQuery, request.query, 'query');
    return logger.query(caller, {
      ...(query.kind !== undefined ? { kind: query.kind as LogKind[] } : {}),
      ...(query.account !== undefined ? { accountId: query.account as AccountId } : {}),
      ...(query.run !== undefined ? { runId: query.run as RunId } : {}),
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
  const refuseInternal = async (name: string): Promise<void> => {
    const existing = (await store.secrets.list()).find((secret) => secret.name === name);
    if (existing?.kind === 'internal') {
      throw new ZelkovaError('permission_denied', 'The API cannot change an internal secret.', { reason: 'internal_secret' });
    }
  };

  route('GET /admin/secrets', async ({ caller }) => {
    await secretsAdmin(caller);
    return { items: await store.secrets.list() };
  });

  route('PUT /admin/secrets/:name', async ({ request, reply, caller }) => {
    await secretsAdmin(caller);
    const { name } = parse(secretParams, request.params, 'path');
    const body = parse(secretBody, request.body, 'body');
    await refuseInternal(name);
    await store.secrets.put(name, body.kind, body.value, caller.accountId);
    reply.code(204);
    return null;
  });

  route('DELETE /admin/secrets/:name', async ({ request, reply, caller }) => {
    await secretsAdmin(caller);
    const { name } = parse(secretParams, request.params, 'path');
    await refuseInternal(name);
    await store.secrets.delete(name, caller.accountId);
    reply.code(204);
    return null;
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
    return { items: page.items.map(adminAccount), ...(page.next !== undefined ? { next: page.next } : {}) };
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
}
