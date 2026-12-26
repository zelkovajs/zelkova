import { z } from 'zod';

import { ACCOUNTS_PERMISSION, ADAPTERS_PERMISSION, LOGS_PERMISSION, NAME_PATTERN, SECRETS_PERMISSION, WORKFLOW_NAME_PATTERN } from '../contracts/index.js';
import type { Caller, Permission } from '../contracts/index.js';
import { ADMINS_PERMISSION, ROLES_PERMISSION } from '../identity/index.js';
import { BUDGET_LIMIT_MAX, BUDGET_SCOPES, MODELS_PERMISSION, USAGE_GROUPS } from '../llm/index.js';
import { LOG_KINDS } from '../logger/index.js';
import { RUN_STATUSES } from '../runtime/index.js';
import type { RunStatus } from '../runtime/index.js';
import { SCHEDULES_PERMISSION } from '../scheduler/index.js';

import type { ApiResponses } from './api.js';

// The schemas of the `/v1` routes. The routes in `api.ts` parse each request with them,
// and `openapi.ts` writes them into the OpenAPI description. So the description and
// the routes use the same schemas.

/** The largest `limit` of a `/v1` list. */
export const API_LIST_LIMIT_MAX = 200;
// The core contracts own the permission of the secrets endpoints, because the console reads it.
export { SECRETS_PERMISSION };

/** An `Idempotency-Key` holds 1 to 255 printable ASCII characters. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/;

export const runParams = z.object({ id: z.string().min(1).max(128) });
export const workflowParams = z.object({ name: z.string().regex(NAME_PATTERN) });
export const startBody = z.object({ input: z.unknown() }).strict();
// runs.answer checks the value against the schema of the wait, and runs.cancel checks the reason.
export const answerBody = z.object({ waitId: z.string().min(1).max(128), value: z.unknown() }).strict();
export const cancelBody = z.object({ reason: z.string().optional() }).strict();
const runStatus = z.enum(RUN_STATUSES as readonly [RunStatus, ...RunStatus[]]);
/** `status` is the status that the client knows. With it, `?wait` ends when the status differs. */
export const getRunQuery = z.object({ wait: z.coerce.number().min(0).optional(), status: runStatus.optional() });
export const listRunsQuery = z.object({
  workflow: z.string().regex(WORKFLOW_NAME_PATTERN).optional(),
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
export const listLogsQuery = z.object({
  kind: logKinds.optional(),
  account: z.string().min(1).max(128).optional(),
  run: z.string().min(1).max(128).optional(),
  workflow: z.string().regex(WORKFLOW_NAME_PATTERN).optional(),
  since: isoTime.optional(),
  until: isoTime.optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(API_LIST_LIMIT_MAX).optional(),
});
/** `GET /v1/runs/{id}/logs` pages the entries of one run. The path gives the run, so the query takes no filter. */
export const listRunLogsQuery = listLogsQuery.pick({ cursor: true, limit: true });
export const secretParams = z.object({ name: z.string().min(1).max(256) });
// Milestone 7: the body holds the reference in the secret store. #712: with the `database`
// store, it holds the value in place of the reference. The handler refuses a body with both or neither.
export const secretBody = z
  .object({ ref: z.string().min(1).max(1024).optional(), value: z.string().min(1).optional() })
  .strict();
// The admin methods of identity check each value again. The schemas only give the form.
export const accountParams = z.object({ id: z.string().min(1).max(128) });
export const credentialParams = z.object({ id: z.string().min(1).max(128) });
export const createServiceAccountBody = z
  .object({
    serviceName: z.string().regex(NAME_PATTERN),
    displayName: z.string().min(1).max(256),
    appRoles: z.array(z.string().min(1).max(256)).max(100).optional(),
  })
  .strict();
export const accountRoleParams = accountParams.extend({ role: z.string().min(1).max(256) });
export const listAccountsQuery = z.object({
  status: z.enum(['invited', 'active', 'suspended']).optional(),
  kind: z.enum(['person', 'service']).optional(),
  role: z.string().min(1).max(256).optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(API_LIST_LIMIT_MAX).optional(),
});
export const inviteBody = z
  .object({
    email: z.string().min(1).max(320),
    displayName: z.string().min(1).max(256),
    systemRole: z.enum(['owner', 'admin', 'member']).optional(),
    appRoles: z.array(z.string().min(1).max(256)).max(100).optional(),
  })
  .strict();
export const suspendBody = z.object({ reason: z.string().min(1) }).strict();
export const systemRoleBody = z.object({ role: z.enum(['owner', 'admin', 'member']) }).strict();
export const grantParams = z.object({ id: z.string().min(1).max(128) });
export const linkParams = z.object({ id: z.string().min(1).max(128) });
export const linkTokenParams = z.object({ token: z.string().min(1).max(128) });
export const startLinkBody = z.object({ provider: z.string().min(1).max(64) }).strict();
export const completeLinkBody = z.object({ state: z.string().min(1).max(128), code: z.string().min(1).max(2048) }).strict();
/** The chat account of a block. The tenant of a provider without tenants is the empty string. */
export const linkBlockQuery = z.object({
  provider: z.string().min(1).max(256),
  tenant: z.string().max(256),
  externalId: z.string().min(1).max(256),
});
export const listLinkBlocksQuery = z.object({
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(API_LIST_LIMIT_MAX).optional(),
});
export const adapterParams = z.object({ id: z.string().min(1).max(128) });
export const connectionParams = z.object({ adapter: z.string().regex(NAME_PATTERN) });
export const registerAdapterBody = z
  .object({
    name: z.string().regex(NAME_PATTERN),
    provider: z.string().regex(NAME_PATTERN),
    tenant: z.string().max(256).optional(),
    autoLinkByEmail: z.boolean().optional(),
  })
  .strict();
/** The thread of the chat endpoint: at most 256 characters after the server decodes the URL. */
export const threadParams = z.object({ thread: z.string().min(1).max(256) });
/** An `IncomingMessage` of the core contracts. The chat session manager checks each value again. */
export const incomingMessageBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('confirm'), sessionId: z.string().min(1).max(128), start: z.boolean() }).strict(),
  z.object({ kind: z.literal('answer'), runId: z.string().min(1).max(128), waitId: z.string().min(1).max(128), value: z.unknown() }).strict(),
]);
/** An outbox cursor: the `seq` of an item. */
const outboxCursor = z.string().regex(/^\d{1,18}$/, 'Use the id of an outbox item.');
/** The query of `GET /v1/adapter/outbox`. A `wait` above 30 seconds counts as 30. */
export const outboxQuery = z.object({
  after: outboxCursor.optional(),
  wait: z.coerce.number().min(0).optional(),
  /** Milestone 7: a comma list of the extra item kinds. `notice` also gives the notice items. */
  kinds: z.string().max(200).optional(),
});
/** The body of `POST /v1/adapter/outbox/ack`. */
export const ackBody = z.object({ upTo: outboxCursor }).strict();
export const modelParams = z.object({ name: z.string().min(1).max(64) });
export const modelBody = z.object({ allowed: z.boolean() }).strict();
/** The scope and the target of a budget. The server decodes the path, so `%2A` becomes `*`. */
export const budgetParams = z.object({
  scope: z.enum(BUDGET_SCOPES as readonly ['account', 'workflow', 'run']),
  target: z.string().min(1).max(256),
});
// llm.admin.setBudget checks the limit again.
export const budgetBody = z
  .object({
    limitUsd: z
      .number()
      .min(0)
      .max(BUDGET_LIMIT_MAX)
      .refine((value) => Math.round(value * 100) / 100 === value, 'Use at most two decimals.'),
  })
  .strict();
/** The default month is the current month, and the default group is `account`. llm.admin.usage refuses a later month. */
export const usageQuery = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM.').optional(),
  groupBy: z.enum(USAGE_GROUPS).optional(),
});
// The scheduler checks each value again: the workflow, the input, the cron expression, the time zone and the account.
export const scheduleParams = z.object({ id: z.string().min(1).max(128) });
const scheduleFields = {
  name: z.string().regex(NAME_PATTERN),
  workflow: z.string().regex(NAME_PATTERN),
  input: z.unknown(),
  when: z.union([
    z.object({ cron: z.string().min(1).max(256), timezone: z.string().min(1).max(64).optional() }).strict(),
    z.object({ at: isoTime }).strict(),
  ]),
  runAs: z.string().min(1).max(128),
  missed: z.enum(['skip', 'catch-up']).optional(),
  overlap: z.enum(['skip', 'queue', 'parallel']).optional(),
  enabled: z.boolean().optional(),
};
export const createScheduleBody = z.object(scheduleFields).strict();
export const updateScheduleBody = z.object(scheduleFields).partial().strict();
export const listFiringsQuery = z.object({ cursor: z.string().min(1).max(512).optional() });
// Milestone 7: the browser connections. The browser module checks each value again.
export const browserConnectionParams = z.object({ name: z.string().min(1).max(128) });
/** The viewport of the login view. The browser module keeps it within 1280 x 720. */
export const loginViewQuery = z.object({
  width: z.coerce.number().int().min(1).max(10_000).default(1280),
  height: z.coerce.number().int().min(1).max(10_000).default(720),
});
const point = { x: z.number().finite(), y: z.number().finite(), modifiers: z.number().int().min(0).max(15) };
/** One input event of the login view (decision 0008, check 6). */
export const loginViewInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('key'), key: z.string().max(64), code: z.string().max(64), keyCode: z.number().int().min(0).max(255), text: z.string().max(8), modifiers: point.modifiers }),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(10_000) }),
  z.object({
    type: z.enum(['mousedown', 'mouseup', 'mousemove']),
    ...point,
    button: z.number().int().min(0).max(4),
    buttons: z.number().int().min(0).max(31),
    clickCount: z.number().int().min(0).max(10),
  }),
  z.object({ type: z.literal('wheel'), ...point, deltaX: z.number().finite(), deltaY: z.number().finite() }),
  z.object({ type: z.enum(['back', 'forward']) }),
  z.object({ type: z.literal('scroll'), x: z.number().finite().min(0), y: z.number().finite().min(0) }),
  z.object({ type: z.literal('copy') }),
]);
/** The code declares the origins, so a body with `origins` is `invalid_input`. */
export const patchBrowserConnectionBody = z
  .object({
    owner: z.string().min(1).max(128).nullable().optional(),
    check: z.object({ cron: z.string().min(1).max(256), timezone: z.string().min(1).max(64).optional() }).strict().nullable().optional(),
  })
  .strict();
/** The Playwright `storageState` JSON. The browser module keeps only the allowed origins. */
export const storageStateBody = z.looseObject({ cookies: z.array(z.unknown()), origins: z.array(z.unknown()) });
/** The JSON of a session file (#887). The browser module checks each field again. */
export const sessionFileBody = z.looseObject({ format: z.string(), publicKey: z.string(), ciphertext: z.string() });

/** A name of a response schema in `components.schemas` of the OpenAPI description. */
export type ResponseSchema =
  | 'StartableWorkflowList'
  | 'RunView'
  | 'RunPage'
  | 'LogPage'
  | 'StepList'
  | 'SectionList'
  | 'Me'
  | 'ClientGrantList'
  | 'LinkChallenge'
  | 'LinkCode'
  | 'LinkStart'
  | 'LinkedIdentity'
  | 'LinkedIdentityList'
  | 'LinkBlockPage'
  | 'SecretList'
  | 'SecretReload'
  | 'SystemInfo'
  | 'AdminAccountPage'
  | 'InvitedAccount'
  | 'ReissuedInvitation'
  | 'AdminAccount'
  | 'IssuedServiceCredential'
  | 'ServiceCredentialList'
  | 'RoleList'
  | 'ToolsDescription'
  | 'ModelList'
  | 'Budget'
  | 'BudgetList'
  | 'UsageReport'
  | 'AdapterRegistrationList'
  | 'RegisteredAdapter'
  | 'RotatedAdapterCredential'
  | 'ConnectionList'
  | 'ConnectionDetails'
  | 'ChatReply'
  | 'Schedule'
  | 'ScheduleList'
  | 'Firing'
  | 'FiringPage'
  | 'BrowserConnection'
  | 'BrowserConnectionList'
  | 'SessionFileKey'
  | 'OpenApiDocument';

/** What the OpenAPI description states about one `/v1` route. */
export interface RouteDoc {
  summary: string;
  /** True for a route that refuses a caller without a session. */
  session?: true;
  /**
   * The permissions that the route needs, in addition to the session. The description
   * lists the route only for a caller that holds each of them.
   */
  permissions?: readonly Permission[];
  /**
   * True for a route of any administrator: a caller with at least one `zelkova:`
   * permission. The description lists the route only for such a caller.
   */
  administrator?: true;
  /**
   * The kinds of `Caller.via` that the route takes. The description lists the route
   * only for a caller of one of these kinds. Without it, the route takes each kind.
   */
  via?: readonly Caller['via']['kind'][];
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** The status of a success. */
  status: 200 | 201 | 204;
  /** The schema of the success body. It is `null` for a route that answers 204. */
  response: ResponseSchema | null;
}

/**
 * The description of each `/v1` route. The typecheck fails when a route of
 * `ApiResponses` has no entry here. `POST /workflows/:name/runs` gets one path for
 * each workflow that the caller may start, so its entry gives only the shared parts.
 */
export const ROUTE_DOCS: { readonly [R in keyof ApiResponses]: RouteDoc } = {
  'GET /workflows': { summary: 'List the workflows that the caller may start, with their input schemas.', status: 200, response: 'StartableWorkflowList' },
  'POST /workflows/:name/runs': { summary: 'Start a run of the workflow.', params: workflowParams, body: startBody, status: 200, response: 'RunView' },
  'GET /runs': { summary: 'List runs.', query: listRunsQuery, status: 200, response: 'RunPage' },
  'GET /runs/:id': {
    summary: 'Read a run. With `wait`, the server waits up to that many seconds (at most 30) for a change of the run.',
    params: runParams,
    query: getRunQuery,
    status: 200,
    response: 'RunView',
  },
  'GET /runs/:id/logs': { summary: 'Read the log entries of a run.', params: runParams, query: listRunLogsQuery, status: 200, response: 'LogPage' },
  'GET /runs/:id/sections': { summary: 'Read the sections of a run.', params: runParams, status: 200, response: 'SectionList' },
  'GET /runs/:id/steps': { summary: 'Read the steps of a run.', params: runParams, status: 200, response: 'StepList' },
  'POST /runs/:id/answer': { summary: 'Answer the open wait of a run.', params: runParams, body: answerBody, status: 200, response: 'RunView' },
  'POST /runs/:id/cancel': { summary: 'Cancel a run.', params: runParams, body: cancelBody, status: 200, response: 'RunView' },
  'GET /me': { summary: 'Read the account of the caller and its permissions.', status: 200, response: 'Me' },
  'GET /me/grants': { summary: 'List the client grants of the caller.', session: true, status: 200, response: 'ClientGrantList' },
  'DELETE /me/grants/:id': { summary: 'Revoke a client grant of the caller.', session: true, params: grantParams, status: 204, response: null },
  'GET /me/link-challenges/:token': {
    summary: 'Read the chat account of a link URL, before the caller confirms the link.',
    session: true,
    params: linkTokenParams,
    status: 200,
    response: 'LinkChallenge',
  },
  'POST /me/link-challenges/:token/confirm': {
    summary: 'Confirm a link from a chat account. The response holds the six-digit code to send to the bot.',
    session: true,
    params: linkTokenParams,
    status: 200,
    response: 'LinkCode',
  },
  'GET /me/links': { summary: 'List the chat accounts that are linked to the caller.', status: 200, response: 'LinkedIdentityList' },
  'POST /me/links': {
    summary: 'Start a link from Zelkova: the response holds the URL of the sign-in page of the chat service.',
    session: true,
    body: startLinkBody,
    status: 200,
    response: 'LinkStart',
  },
  'POST /me/links/callback': {
    summary: 'End a link from Zelkova with the `state` and the `code` of the sign-in callback. The response holds the link.',
    session: true,
    body: completeLinkBody,
    status: 200,
    response: 'LinkedIdentity',
  },
  'DELETE /me/links/:id': { summary: 'Remove a link of a chat account of the caller.', params: linkParams, status: 204, response: null },
  'GET /admin/logs': {
    summary: 'Query the log.',
    session: true,
    permissions: [LOGS_PERMISSION],
    query: listLogsQuery,
    status: 200,
    response: 'LogPage',
  },
  'GET /admin/secrets': { summary: 'List the secrets, without their values.', session: true, permissions: [SECRETS_PERMISSION], status: 200, response: 'SecretList' },
  'POST /admin/secrets/reload': {
    summary: 'Read each reference of the secret store again on every instance.',
    session: true,
    permissions: [SECRETS_PERMISSION],
    status: 200,
    response: 'SecretReload',
  },
  'PUT /admin/secrets/:name': {
    summary: 'Store the reference of a secret, or its value with the database secret store.',
    session: true,
    permissions: [SECRETS_PERMISSION],
    params: secretParams,
    body: secretBody,
    status: 204,
    response: null,
  },
  'DELETE /admin/secrets/:name': {
    summary: 'Delete a secret.',
    session: true,
    permissions: [SECRETS_PERMISSION],
    params: secretParams,
    status: 204,
    response: null,
  },
  'GET /admin/system': {
    summary: 'Read the system information: the master key provider, the last migration, and the run counts and instances for zelkova:runs-all. Any administrator may read it.',
    session: true,
    administrator: true,
    status: 200,
    response: 'SystemInfo',
  },
  'GET /admin/accounts': {
    summary: 'List accounts.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    query: listAccountsQuery,
    status: 200,
    response: 'AdminAccountPage',
  },
  'POST /admin/accounts': {
    summary: 'Invite a person.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    body: inviteBody,
    status: 201,
    response: 'InvitedAccount',
  },
  'POST /admin/accounts/:id/suspend': {
    summary: 'Suspend an account.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: accountParams,
    body: suspendBody,
    status: 204,
    response: null,
  },
  'POST /admin/accounts/:id/reactivate': {
    summary: 'Reactivate a suspended account.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: accountParams,
    status: 204,
    response: null,
  },
  'POST /admin/accounts/:id/invitation': {
    summary: 'Give an invited account a new invitation.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: accountParams,
    status: 200,
    response: 'ReissuedInvitation',
  },
  'POST /admin/service-accounts': {
    summary: 'Create a service account.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    body: createServiceAccountBody,
    status: 201,
    response: 'AdminAccount',
  },
  'GET /admin/accounts/:id/credentials': {
    summary: 'List the active client credentials of a service account, without their secrets.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: accountParams,
    status: 200,
    response: 'ServiceCredentialList',
  },
  'POST /admin/accounts/:id/credentials': {
    summary: 'Issue a client credential to a service account. Only this response holds the client secret.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: accountParams,
    status: 201,
    response: 'IssuedServiceCredential',
  },
  'DELETE /admin/credentials/:id': {
    summary: 'Revoke a client credential of a service account. The next request with its token fails.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: credentialParams,
    status: 204,
    response: null,
  },
  'PUT /admin/accounts/:id/roles/:role': {
    summary: 'Assign a role to an account.',
    session: true,
    permissions: [ROLES_PERMISSION],
    params: accountRoleParams,
    status: 204,
    response: null,
  },
  'DELETE /admin/accounts/:id/roles/:role': {
    summary: 'Remove a role from an account.',
    session: true,
    permissions: [ROLES_PERMISSION],
    params: accountRoleParams,
    status: 204,
    response: null,
  },
  'PUT /admin/accounts/:id/system-role': {
    summary:
      'Give an account a system role. A change to `admin` or `owner` ends each session of the account. A service account can only be `member`. The change of the last active owner answers 409 `conflict`.',
    session: true,
    permissions: [ADMINS_PERMISSION],
    params: accountParams,
    body: systemRoleBody,
    status: 204,
    response: null,
  },
  'GET /admin/accounts/:id/links': {
    summary: 'List the chat accounts that are linked to an account, the newest first.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: accountParams,
    status: 200,
    response: 'LinkedIdentityList',
  },
  'DELETE /admin/links/:id': {
    summary: 'Remove the link of a chat account. The removal also blocks the automatic link by email of that chat account.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    params: linkParams,
    status: 204,
    response: null,
  },
  'GET /admin/link-blocks': {
    summary: 'List the chat accounts that the link by email does not link, the newest first.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    query: listLinkBlocksQuery,
    status: 200,
    response: 'LinkBlockPage',
  },
  'DELETE /admin/link-blocks': {
    summary: 'Remove the block of the automatic link by email of a chat account. A chat account without a block does not change.',
    session: true,
    permissions: [ACCOUNTS_PERMISSION],
    query: linkBlockQuery,
    status: 204,
    response: null,
  },
  'GET /admin/roles': { summary: 'List the roles and the accounts that hold them.', session: true, permissions: [ROLES_PERMISSION, ACCOUNTS_PERMISSION], status: 200, response: 'RoleList' },
  'GET /admin/contexts': {
    summary: 'List the data contexts with their operations and the tools, each list in name order. Any administrator may read them.',
    session: true,
    administrator: true,
    status: 200,
    response: 'ToolsDescription',
  },
  'GET /admin/models': { summary: 'List the registered models.', session: true, permissions: [MODELS_PERMISSION], status: 200, response: 'ModelList' },
  'PUT /admin/models/:name': {
    summary: 'Allow or refuse a model.',
    session: true,
    permissions: [MODELS_PERMISSION],
    params: modelParams,
    body: modelBody,
    status: 204,
    response: null,
  },
  'GET /admin/budgets': { summary: 'List the model budgets, ordered by scope and target.', session: true, permissions: [MODELS_PERMISSION], status: 200, response: 'BudgetList' },
  'GET /admin/budgets/:scope/:target': {
    summary: 'Read one model budget. The target * is the default of the scope. Send it as * or as %2A.',
    session: true,
    permissions: [MODELS_PERMISSION],
    params: budgetParams,
    status: 200,
    response: 'Budget',
  },
  'PUT /admin/budgets/:scope/:target': {
    summary: 'Set a model budget in USD. The target is an account ID for account, a workflow name for workflow and run, or * for the default of the scope.',
    session: true,
    permissions: [MODELS_PERMISSION],
    params: budgetParams,
    body: budgetBody,
    status: 204,
    response: null,
  },
  'DELETE /admin/budgets/:scope/:target': {
    summary: 'Remove a model budget. A budget that does not exist changes nothing.',
    session: true,
    permissions: [MODELS_PERMISSION],
    params: budgetParams,
    status: 204,
    response: null,
  },
  'GET /admin/usage': {
    summary: 'Report the model usage of one calendar month in UTC, grouped by account, workflow or model, the highest cost first.',
    session: true,
    permissions: [MODELS_PERMISSION],
    query: usageQuery,
    status: 200,
    response: 'UsageReport',
  },
  'GET /admin/adapters': {
    summary: 'List the chat service adapter registrations, without their credentials.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    status: 200,
    response: 'AdapterRegistrationList',
  },
  'POST /admin/adapters': {
    summary: 'Register a chat service adapter. Only this response holds its credential.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    body: registerAdapterBody,
    status: 201,
    response: 'RegisteredAdapter',
  },
  'POST /admin/adapters/:id/rotate': {
    summary: 'Replace the credential of a chat service adapter. The old credential fails at once.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    params: adapterParams,
    status: 200,
    response: 'RotatedAdapterCredential',
  },
  'DELETE /admin/adapters/:id': {
    summary: 'Revoke a chat service adapter. The next request with its credential fails.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    params: adapterParams,
    status: 204,
    response: null,
  },
  'GET /admin/connections': {
    summary: 'List the data and storage adapters and the models, and the state of each one.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    status: 200,
    response: 'ConnectionList',
  },
  'GET /admin/connections/:adapter': {
    summary: 'Read one data or storage adapter: its source, its operations, and what its account can access in the source. No reply holds a credential.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    params: connectionParams,
    status: 200,
    response: 'ConnectionDetails',
  },
  'GET /admin/schedules': { summary: 'List the schedules.', session: true, permissions: [SCHEDULES_PERMISSION], status: 200, response: 'ScheduleList' },
  'GET /admin/schedules/workflows': {
    summary: 'List each workflow that a schedule can name, with its input schema. The list does not depend on the permissions of the caller.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    status: 200,
    response: 'StartableWorkflowList',
  },
  'POST /admin/schedules': {
    summary: 'Create a schedule. The account in `runAs` must be active and may start the workflow.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    body: createScheduleBody,
    status: 201,
    response: 'Schedule',
  },
  'GET /admin/schedules/:id': {
    summary: 'Read a schedule.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    params: scheduleParams,
    status: 200,
    response: 'Schedule',
  },
  'PATCH /admin/schedules/:id': {
    summary:
      'Change a schedule. A change of `when` or `enabled` computes the next due time from now. If a different change came first, or a firing has no run yet, the answer is 409 `conflict`: read the schedule again, then send the change again.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    params: scheduleParams,
    body: updateScheduleBody,
    status: 200,
    response: 'Schedule',
  },
  'DELETE /admin/schedules/:id': {
    summary: 'Delete a schedule and its firings.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    params: scheduleParams,
    status: 204,
    response: null,
  },
  'POST /admin/schedules/:id/fire': {
    summary: 'Fire a schedule once now. The overlap policy does not apply, and the next due time does not change.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    params: scheduleParams,
    status: 200,
    response: 'Firing',
  },
  'GET /admin/schedules/:id/firings': {
    summary: 'List the firings of a schedule, newest first.',
    session: true,
    permissions: [SCHEDULES_PERMISSION],
    params: scheduleParams,
    query: listFiringsQuery,
    status: 200,
    response: 'FiringPage',
  },
  'GET /browser-connections': {
    summary: 'List the browser connections that the caller owns. A caller with `zelkova:adapters` in a session gets each connection. No reply holds a session.',
    status: 200,
    response: 'BrowserConnectionList',
  },
  'GET /browser-connections/:name': {
    summary:
      'Read a browser connection, with its allowed origins and its `loginUrl`. The owner or `zelkova:adapters` in a session can read it.',
    params: browserConnectionParams,
    status: 200,
    response: 'BrowserConnection',
  },
  'PATCH /browser-connections/:name': {
    summary: 'Change the owner or the check setting of a browser connection. The owner must be an active person. The code declares the origins, so a body with `origins` is 400 `invalid_input`.',
    session: true,
    permissions: [ADAPTERS_PERMISSION],
    params: browserConnectionParams,
    body: patchBrowserConnectionBody,
    status: 200,
    response: 'BrowserConnection',
  },
  'PUT /browser-connections/:name/session': {
    summary:
      'Save a new session of a browser connection: the Playwright `storageState` JSON. The owner or `zelkova:adapters` in a session can save it. The session check of the adapter runs on the browser worker first. A failed check is 400 `invalid_input`, and nothing changes. With no free context or no worker, the reply is 503 `source_unavailable`.',
    session: true,
    params: browserConnectionParams,
    body: storageStateBody,
    status: 200,
    response: 'BrowserConnection',
  },
  'DELETE /browser-connections/:name/session': {
    summary: 'Log out a browser connection: delete its session. The status becomes `needs-login`.',
    session: true,
    params: browserConnectionParams,
    status: 204,
    response: null,
  },
  'POST /browser-connections/:name/session-file-keys': {
    summary:
      'Create a one-time X25519 public key and the ticket of the command `zelkova-browser login --ticket`. The instance keeps the private key encrypted, for one upload to this connection, for 30 minutes.',
    session: true,
    params: browserConnectionParams,
    status: 201,
    response: 'SessionFileKey',
  },
  'PUT /browser-connections/:name/session-file': {
    summary:
      'Save a new session of a browser connection from an encrypted session file. The owner or `zelkova:adapters` in a session can upload it. The key of the file works for one upload; the instance then deletes it. A file that does not match a valid key, or that does not decrypt, is 400 `invalid_input`. With no free context or no worker, the reply is 503 `source_unavailable`, and the key stays valid.',
    session: true,
    params: browserConnectionParams,
    body: sessionFileBody,
    status: 200,
    response: 'BrowserConnection',
  },
  'POST /threads/:thread/messages': {
    summary:
      'Send a chat message to the chat session manager. A chat service adapter or a session caller can send it. The response is the reply of the manager.',
    via: ['adapter', 'session'],
    params: threadParams,
    body: incomingMessageBody,
    status: 200,
    response: 'ChatReply',
  },
  'GET /openapi.json': {
    summary: 'Read this OpenAPI description. It lists only the routes and the workflows that the caller may use.',
    status: 200,
    response: 'OpenApiDocument',
  },
};
