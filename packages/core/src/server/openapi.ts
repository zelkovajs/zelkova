import { z } from 'zod';

import { ERROR_CODES, isAdministrator } from '../contracts/index.js';
import type { Caller, Permission, StartableWorkflow } from '../contracts/index.js';
import { LOG_KINDS } from '../logger/index.js';
import { RUN_STATUSES } from '../runtime/index.js';

import type { ApiResponses } from './api.js';
import { ROUTE_DOCS } from './routes.js';
import type { RouteDoc } from './routes.js';

// The OpenAPI description of the web server.

/** An OpenAPI 3.1 document, as JSON. */
export type OpenApiDocument = { openapi: '3.1.1' } & Record<string, unknown>;

/** The name of the session cookie. Identity sets it with Better Auth and secure cookies. */
export const SESSION_COOKIE_NAME = '__Secure-better-auth.session_token';

/** The extension that marks an operation that refuses a caller without a session. */
export const SESSION_ONLY_EXTENSION = 'x-zelkova-session-only';

/** The most documents that one server keeps in its cache. */
const CACHE_SIZE = 64;

type ApiRoute = keyof ApiResponses;
type Json = Record<string, unknown>;

const timestamp: Json = { type: 'string', description: 'An ISO 8601 time in UTC.' };
const nullableTimestamp: Json = { type: ['string', 'null'], description: 'An ISO 8601 time in UTC.' };
const page = (item: string): Json => ({
  type: 'object',
  required: ['items'],
  properties: { items: { type: 'array', items: { $ref: `#/components/schemas/${item}` } }, next: { type: 'string' } },
});
const list = (item: string | Json): Json => ({
  type: 'object',
  required: ['items'],
  properties: { items: { type: 'array', items: typeof item === 'string' ? { $ref: `#/components/schemas/${item}` } : item } },
});

/** The response schemas. They follow the types of `@zelkovajs/core/contracts`. */
const SCHEMAS: Json = {
  Error: {
    type: 'object',
    description: 'The error body of the core contracts.',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'requestId'],
        properties: {
          code: { type: 'string', enum: [...ERROR_CODES] },
          message: { type: 'string' },
          details: { type: 'object' },
          requestId: { type: 'string' },
          runId: { type: 'string' },
        },
      },
    },
  },
  StartableWorkflow: {
    type: 'object',
    required: ['name', 'description', 'version', 'inputSchema'],
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      version: { type: 'integer' },
      inputSchema: { type: 'object', description: 'The input schema of the workflow, as a JSON Schema.' },
      diagram: {
        type: 'object',
        description: 'The sections in `run()` and the paths between them. Absent for a workflow with no section.',
        required: ['sections', 'arrows'],
        properties: {
          sections: { type: 'array', items: { type: 'string' } },
          arrows: {
            type: 'array',
            items: {
              type: 'object',
              description: 'The position 0 is the start, `n` is the section `n`, and the position after the last section is the end.',
              required: ['from', 'to'],
              properties: { from: { type: 'integer' }, to: { type: 'integer' }, when: { type: 'string', description: 'The condition of the path, as the code states it.' } },
            },
          },
        },
      },
    },
  },
  StartableWorkflowList: list('StartableWorkflow'),
  ChatReply: {
    type: 'object',
    description: 'A `Reply` of the chat session manager. `kind` tells which other fields it holds.',
    required: ['kind', 'text'],
    properties: {
      kind: { type: 'string', enum: ['message', 'question', 'confirm', 'started', 'link'] },
      text: { type: 'string' },
      sessionId: { type: 'string', description: 'For `confirm`: the session to confirm.' },
      workflow: { type: 'string', description: 'For `confirm`: the proposed workflow.' },
      input: { description: 'For `confirm`: the proposed input.' },
      runId: { type: 'string', description: 'For `started`: the new run.' },
      url: { type: 'string', description: 'For `link`: the URL of the link page.' },
    },
  },
  RunView: {
    type: 'object',
    required: ['id', 'workflow', 'workflowVersion', 'status', 'trigger', 'createdAt', 'startedAt', 'finishedAt', 'restrictedModels', 'restrictedContexts'],
    properties: {
      id: { type: 'string' },
      workflow: { type: 'string' },
      workflowVersion: { type: 'integer' },
      status: { type: 'string', enum: [...RUN_STATUSES] },
      trigger: { type: 'string', enum: ['api', 'mcp', 'chat', 'schedule'] },
      accountId: {
        type: 'string',
        description: 'The account that started the run. Only GET /v1/runs with all=true or account=<id> sets it. Both need zelkova:runs-all.',
      },
      createdAt: timestamp,
      startedAt: nullableTimestamp,
      finishedAt: nullableTimestamp,
      result: { description: 'The result. Only the starter and a caller with zelkova:runs-all see it.' },
      error: {
        type: 'object',
        required: ['code', 'step', 'message'],
        properties: { code: { type: 'string', enum: [...ERROR_CODES] }, step: { type: ['string', 'null'] }, message: { type: 'string' } },
      },
      cancelReason: { type: 'string' },
      lost: {
        type: 'array',
        items: { type: 'string', enum: ['result', 'error.message', 'wait.question'] },
        description:
          'Each field whose value a lost data key encrypted, after zelkova keys reset. The view does not hold the value. A lost wait.question is an empty string. Absent when nothing is lost.',
      },
      restrictedModels: {
        type: ['array', 'null'],
        items: { type: 'string' },
        description: 'The models that the run may use after it read a restricted data context. null before such a read.',
      },
      restrictedContexts: {
        type: ['array', 'null'],
        items: {
          type: 'object',
          required: ['name', 'models'],
          properties: { name: { type: 'string' }, models: { type: 'array', items: { type: 'string' } } },
        },
        description: 'The restricted data contexts that the run read, in the order of the first read of each. Each holds the models that the run may use after that read. null before such a read.',
      },
      wait: {
        type: 'object',
        required: ['id', 'name', 'question', 'answerSchema', 'timeoutAt', 'mayAnswer'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          question: { type: 'string' },
          answerSchema: { type: 'object', description: 'The schema of the answer, as a JSON Schema.' },
          timeoutAt: nullableTimestamp,
          mayAnswer: { type: 'boolean' },
          relogin: {
            type: 'object',
            required: ['connection', 'loginViewUrl'],
            properties: { connection: { type: 'string' }, loginViewUrl: { type: 'string' } },
            description: 'Only on a re-login wait of a browser connection. A saved session ends the wait, so the client shows this link and no answer form.',
          },
        },
      },
    },
  },
  RunPage: page('RunView'),
  LogView: {
    type: 'object',
    required: ['id', 'at', 'kind', 'outcome'],
    properties: {
      id: { type: 'string' },
      at: timestamp,
      kind: { type: 'string', enum: [...LOG_KINDS] },
      requestId: { type: 'string' },
      runId: { type: 'string' },
      workflow: { type: 'string' },
      accountId: { type: 'string' },
      name: { type: 'string' },
      outcome: { type: 'string', enum: ['ok', 'error'] },
      errorCode: { type: 'string', enum: [...ERROR_CODES] },
      durationMs: { type: 'number' },
      usage: { type: 'object' },
      meta: { type: 'object' },
      data: {},
    },
  },
  LogPage: page('LogView'),
  StepList: list({
    type: 'object',
    required: ['name', 'status', 'attempts', 'startedAt', 'finishedAt'],
    properties: {
      name: { type: 'string' },
      status: { type: 'string', enum: ['retrying', 'completed', 'failed'] },
      attempts: { type: 'integer' },
      startedAt: timestamp,
      finishedAt: nullableTimestamp,
      result: {},
      errorCode: { type: 'string', enum: [...ERROR_CODES] },
      lost: {
        type: 'array',
        items: { type: 'string', enum: ['result'] },
        description: 'The result is lost after zelkova keys reset, and the step has no result. Absent when nothing is lost.',
      },
    },
  }),
  SectionList: list({
    type: 'object',
    required: ['name', 'status'],
    properties: {
      name: { type: 'string' },
      status: { type: 'string', enum: ['running', 'waiting', 'completed', 'failed', 'cancelled'] },
      waits: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'status'],
          properties: {
            name: { type: 'string' },
            status: { type: 'string', enum: ['open', 'answered', 'timed_out', 'cancelled'] },
            tool: { type: 'string', description: 'Only on the approval of a tool call: the tool.' },
          },
        },
        description: 'The waits of the section, in order. Absent for a caller who may only answer the open wait of the run.',
      },
    },
  }),
  Account: {
    type: 'object',
    required: ['id', 'kind', 'displayName', 'email', 'serviceName', 'status', 'systemRole', 'appRoles', 'createdAt'],
    properties: {
      id: { type: 'string' },
      kind: { type: 'string', enum: ['person', 'service'] },
      displayName: { type: 'string' },
      email: { type: ['string', 'null'] },
      serviceName: { type: ['string', 'null'] },
      status: { type: 'string', enum: ['invited', 'active', 'suspended'] },
      systemRole: { type: 'string', enum: ['owner', 'admin', 'member'] },
      appRoles: { type: 'array', items: { type: 'string' } },
      createdAt: timestamp,
    },
  },
  Me: {
    type: 'object',
    required: ['account', 'via', 'access', 'console'],
    properties: {
      account: { $ref: '#/components/schemas/Account' },
      via: { type: 'string', description: 'How the request arrived: the kind of `Caller.via`.' },
      access: { type: 'object', description: 'The permissions of the caller and where they come from.' },
      console: { type: 'object', description: 'The settings of the console.' },
    },
  },
  ClientGrantList: list({
    type: 'object',
    required: ['id', 'accountId', 'clientId', 'clientName', 'scope', 'createdAt', 'lastUsedAt', 'revokedAt'],
    properties: {
      id: { type: 'string' },
      accountId: { type: 'string' },
      clientId: { type: 'string' },
      clientName: { type: 'string' },
      scope: { oneOf: [{ type: 'array', items: { type: 'string' } }, { const: 'all' }] },
      createdAt: timestamp,
      lastUsedAt: nullableTimestamp,
      revokedAt: nullableTimestamp,
    },
  }),
  LinkedIdentity: {
    type: 'object',
    required: ['id', 'accountId', 'provider', 'tenant', 'externalId', 'displayName', 'verifiedVia', 'verifiedAt'],
    properties: {
      id: { type: 'string' },
      accountId: { type: 'string' },
      provider: { type: 'string' },
      tenant: { type: 'string' },
      externalId: { type: 'string', description: 'The user ID on the platform.' },
      displayName: { type: ['string', 'null'] },
      verifiedVia: { type: 'string', enum: ['oauth', 'channel-code', 'email-policy'] },
      verifiedAt: timestamp,
    },
  },
  LinkedIdentityList: list('LinkedIdentity'),
  LinkBlockAccount: {
    type: 'object',
    required: ['id', 'displayName', 'email'],
    properties: { id: { type: 'string' }, displayName: { type: 'string' }, email: { type: ['string', 'null'] } },
  },
  LinkBlock: {
    type: 'object',
    required: ['provider', 'tenant', 'externalId', 'displayName', 'account', 'blockedBy', 'createdAt'],
    properties: {
      provider: { type: 'string' },
      tenant: { type: 'string' },
      externalId: { type: 'string', description: 'The user ID on the platform.' },
      displayName: { type: ['string', 'null'], description: 'The name of the chat account. `null` when Zelkova does not know it.' },
      account: {
        oneOf: [{ $ref: '#/components/schemas/LinkBlockAccount' }, { type: 'null' }],
        description: 'The account of the removed link. `null` for a block from before the migration of issue #510.',
      },
      blockedBy: { $ref: '#/components/schemas/LinkBlockAccount' },
      createdAt: timestamp,
    },
  },
  LinkBlockPage: page('LinkBlock'),
  LinkStart: {
    type: 'object',
    required: ['url', 'expiresAt'],
    properties: { url: { type: 'string', description: 'The URL of the sign-in page of the chat service.' }, expiresAt: timestamp },
  },
  LinkChallenge: {
    type: 'object',
    required: ['provider', 'displayName', 'expiresAt'],
    properties: { provider: { type: 'string' }, displayName: { type: ['string', 'null'] }, expiresAt: timestamp },
  },
  LinkCode: {
    type: 'object',
    required: ['code', 'expiresAt'],
    properties: {
      code: { type: 'string', description: 'The six-digit code to send to the bot. No later response holds it.' },
      expiresAt: timestamp,
    },
  },
  SecretList: {
    type: 'object',
    required: ['items', 'store'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'ref', 'usedBy', 'updatedAt', 'updatedBy', 'hasValue', 'lastRead'],
          properties: {
            name: { type: 'string' },
            ref: { type: 'string', description: 'The reference in the secret store. It is not a secret. For the database store, it is the name.' },
            usedBy: { type: 'array', items: { type: 'string' } },
            updatedAt: timestamp,
            updatedBy: { type: 'string' },
            hasValue: { type: 'boolean', description: 'True if this instance holds a value for the name.' },
            lastRead: {
              type: ['object', 'null'],
              required: ['at', 'code', 'reason'],
              properties: {
                at: timestamp,
                code: { type: ['string', 'null'], description: 'null after a good read.' },
                reason: { type: ['string', 'null'], description: 'details.reason of a failed read, for example data_key_lost.' },
              },
            },
          },
        },
      },
      store: {
        type: 'object',
        required: ['id', 'state', 'code', 'at'],
        description: 'The ID of the secret store adapter and the result of its last call.',
        properties: {
          id: { type: 'string' },
          state: { type: 'string', enum: ['ok', 'unavailable', 'unknown'] },
          code: { type: ['string', 'null'] },
          at: { type: ['string', 'null'], format: 'date-time' },
        },
      },
    },
  },
  SecretReload: {
    type: 'object',
    required: ['changed'],
    properties: { changed: { type: 'array', items: { type: 'string' }, description: 'The names whose value changed on this instance.' } },
  },
  SystemInfo: {
    type: 'object',
    required: ['masterKeyProvider', 'lastMigration', 'stats'],
    description: 'The body never holds a key, a key reference or a data key.',
    properties: {
      masterKeyProvider: { type: 'string', description: 'The ID of the master key provider, for example env or gcp-kms.' },
      lastMigration: {
        type: ['object', 'null'],
        required: ['id', 'appliedAt'],
        description: 'The last migration that the store applied.',
        properties: { id: { type: 'string' }, appliedAt: { type: 'string', format: 'date-time' } },
      },
      stats: {
        type: ['object', 'null'],
        required: ['byStatus', 'oldestQueuedSeconds', 'instances'],
        description: 'The run counts and the instances. Null if the caller does not hold zelkova:runs-all.',
        properties: {
          byStatus: {
            type: 'object',
            required: [...RUN_STATUSES],
            properties: Object.fromEntries(RUN_STATUSES.map((status) => [status, { type: 'integer' }])),
          },
          oldestQueuedSeconds: { type: ['number', 'null'], description: 'The age of the oldest queued run. Null if no run is queued.' },
          instances: { type: 'array', items: { $ref: '#/components/schemas/InstanceView' } },
        },
      },
    },
  },
  InstanceView: {
    type: 'object',
    required: ['id', 'host', 'version', 'startedAt', 'lastSeenAt', 'running', 'state', 'logger'],
    properties: {
      id: { type: 'string' },
      host: { type: 'string' },
      version: { type: 'string' },
      startedAt: { type: 'string', format: 'date-time' },
      lastSeenAt: { type: 'string', format: 'date-time', description: 'The last heartbeat.' },
      running: { type: 'integer', description: 'The runs that the instance executed at its last heartbeat.' },
      state: { type: 'string', enum: ['live', 'lost', 'stopped'], description: 'lost: no heartbeat for runtime.instanceTimeout.' },
      logger: {
        type: ['object', 'null'],
        required: ['status', 'buffered', 'droppedLast5m', 'lastWriteError'],
        description: 'The logger health at the last heartbeat.',
        properties: {
          status: { type: 'string', enum: ['ok', 'degraded'] },
          buffered: { type: 'integer' },
          droppedLast5m: { type: 'integer' },
          lastWriteError: {
            type: ['object', 'null'],
            required: ['at', 'error'],
            properties: { at: { type: 'string', format: 'date-time' }, error: { type: 'string' } },
          },
        },
      },
    },
  },
  AdminAccount: {
    allOf: [
      { $ref: '#/components/schemas/Account' },
      { type: 'object', required: ['unknownRoles'], properties: { unknownRoles: { type: 'array', items: { type: 'string' } } } },
    ],
  },
  ListedAdminAccount: {
    allOf: [
      { $ref: '#/components/schemas/AdminAccount' },
      {
        type: 'object',
        required: ['factors'],
        properties: {
          factors: {
            type: ['object', 'null'],
            required: ['passkeys', 'totp', 'required'],
            properties: { passkeys: { type: 'integer' }, totp: { type: 'boolean' }, required: { type: 'boolean' } },
            description: 'The second factors of a person, as counts and flags only. null for a service account.',
          },
        },
      },
    ],
  },
  AdminAccountPage: page('ListedAdminAccount'),
  InvitedAccount: {
    type: 'object',
    required: ['account', 'inviteUrl'],
    properties: { account: { $ref: '#/components/schemas/AdminAccount' }, inviteUrl: { type: 'string' } },
  },
  ReissuedInvitation: { type: 'object', required: ['inviteUrl'], properties: { inviteUrl: { type: 'string' } } },
  IssuedServiceCredential: {
    type: 'object',
    required: ['id', 'clientId', 'clientSecret'],
    properties: {
      id: { type: 'string' },
      clientId: { type: 'string' },
      clientSecret: { type: 'string', description: 'The client secret. No later response holds it.' },
    },
  },
  ServiceCredentialList: list({
    type: 'object',
    required: ['id', 'clientId', 'createdAt', 'lastUsedAt'],
    properties: { id: { type: 'string' }, clientId: { type: 'string' }, createdAt: timestamp, lastUsedAt: nullableTimestamp },
  }),
  RoleList: list({
    type: 'object',
    required: ['name', 'description', 'permissions', 'accounts'],
    properties: {
      name: { type: 'string' },
      description: { type: ['string', 'null'] },
      permissions: { type: 'array', items: { type: 'string' } },
      accounts: { type: 'array', items: { type: 'object' } },
    },
  }),
  ToolsDescription: {
    type: 'object',
    required: ['contexts', 'tools'],
    properties: {
      contexts: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'restrictedModels', 'adapters', 'operations'],
          properties: {
            name: { type: 'string' },
            restrictedModels: {
              type: ['array', 'null'],
              items: { type: 'string' },
              description: 'The models that may read the results of the context. `null` when the context is not restricted.',
            },
            adapters: { type: 'array', items: { type: 'string' } },
            operations: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'permissions', 'effect', 'onSourceFailure'],
                properties: {
                  name: { type: 'string' },
                  permissions: { type: 'array', items: { type: 'string' } },
                  effect: { type: 'string', enum: ['read', 'write'] },
                  onSourceFailure: { type: 'string', enum: ['fail', 'partial'] },
                },
              },
            },
          },
        },
      },
      tools: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'description', 'effect', 'permissions', 'repeatSafe'],
          properties: {
            name: { type: 'string' },
            description: { type: 'string' },
            effect: { type: 'string', enum: ['read', 'action'] },
            permissions: { type: 'array', items: { type: 'string' } },
            repeatSafe: { type: 'boolean' },
          },
        },
      },
    },
  },
  ModelList: list({
    type: 'object',
    required: ['name', 'kind', 'allowed', 'available', 'lastErrorCode', 'lastErrorAt', 'capabilities', 'price'],
    properties: {
      name: { type: 'string' },
      kind: { type: 'string' },
      allowed: { type: 'boolean' },
      available: { type: 'boolean' },
      lastErrorCode: { type: ['string', 'null'], enum: [...ERROR_CODES, null] },
      lastErrorAt: nullableTimestamp,
      capabilities: { type: ['object', 'null'] },
      price: { type: ['object', 'null'] },
    },
  }),
  Budget: {
    type: 'object',
    required: ['scope', 'target', 'limitUsd', 'updatedBy', 'updatedAt'],
    properties: {
      scope: { type: 'string', enum: ['account', 'workflow', 'run'] },
      target: { type: 'string', description: 'An account ID for account, a workflow name for workflow and run, or * for the default of the scope.' },
      limitUsd: { type: 'number' },
      updatedBy: { type: 'string' },
      updatedAt: timestamp,
    },
  },
  BudgetList: list('Budget'),
  UsageReport: {
    type: 'object',
    required: ['month', 'groupBy', 'items'],
    properties: {
      month: { type: 'string', description: 'A calendar month in UTC: YYYY-MM.' },
      groupBy: { type: 'string', enum: ['account', 'workflow', 'model'] },
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['key', 'costUsd', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'calls', 'failedCalls'],
          properties: {
            key: { type: ['string', 'null'], description: 'The account ID, the workflow name or the model name. null for the chat calls in a report by workflow.' },
            costUsd: { type: 'number' },
            inputTokens: { type: 'integer' },
            outputTokens: { type: 'integer' },
            cachedInputTokens: { type: 'integer' },
            calls: { type: 'integer', description: 'Each recorded adapter call, also each failed call.' },
            failedCalls: { type: 'integer', description: 'The failed calls. They add no tokens and no cost.' },
          },
        },
      },
    },
  },
  AdapterRegistration: {
    type: 'object',
    required: ['id', 'name', 'provider', 'tenant', 'autoLinkByEmail', 'status', 'createdAt', 'lastUsedAt'],
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      provider: { type: 'string' },
      tenant: { type: 'string' },
      autoLinkByEmail: { type: 'boolean' },
      status: { type: 'string', enum: ['active', 'revoked'] },
      createdAt: timestamp,
      lastUsedAt: nullableTimestamp,
    },
  },
  AdapterRegistrationList: {
    type: 'object',
    required: ['items', 'inProcess'],
    properties: {
      items: { type: 'array', items: { $ref: '#/components/schemas/AdapterRegistration' } },
      inProcess: {
        type: 'array',
        description: 'The state of each entry of `chat.adapters`, as the instance that answers sees it.',
        items: {
          type: 'object',
          required: ['registration', 'package', 'state', 'instance', 'error'],
          properties: {
            registration: { type: 'string' },
            package: { type: 'string' },
            state: { type: 'string', enum: ['running', 'off', 'failed', 'refused'] },
            instance: { type: ['string', 'null'], description: 'The ID of the instance that answers, if it runs the adapter. `null` for a different instance.' },
            error: { type: ['string', 'null'], description: 'The last error of a `failed` or `refused` adapter, without a token.' },
          },
        },
      },
    },
  },
  RegisteredAdapter: {
    type: 'object',
    required: ['registration', 'credential'],
    properties: {
      registration: { $ref: '#/components/schemas/AdapterRegistration' },
      credential: { type: 'string', description: 'The credential of the adapter. No later response holds it.' },
    },
  },
  RotatedAdapterCredential: {
    type: 'object',
    required: ['credential'],
    properties: { credential: { type: 'string', description: 'The new credential. The old one fails at once.' } },
  },
  ConnectionList: {
    type: 'object',
    required: ['items', 'models'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['adapter', 'kind', 'secret', 'status', 'lastErrorCode', 'lastErrorAt'],
          properties: {
            adapter: { type: 'string' },
            kind: { type: 'string' },
            secret: { type: ['string', 'null'], description: 'The name of the connection secret. `null` when the adapter needs no credential.' },
            status: { type: 'string', enum: ['available', 'unavailable'] },
            lastErrorCode: { type: ['string', 'null'], enum: [...ERROR_CODES, null] },
            lastErrorAt: nullableTimestamp,
          },
        },
      },
      models: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'kind', 'status', 'lastErrorCode', 'lastErrorAt'],
          properties: {
            name: { type: 'string' },
            kind: { type: 'string' },
            status: { type: 'string', enum: ['available', 'unavailable'] },
            lastErrorCode: { type: ['string', 'null'], enum: [...ERROR_CODES, null] },
            lastErrorAt: nullableTimestamp,
          },
        },
      },
    },
  },
  ConnectionDetails: {
    type: 'object',
    required: ['adapter', 'kind', 'secret', 'status', 'lastErrorCode', 'lastErrorAt', 'type', 'source', 'operations', 'grants'],
    properties: {
      adapter: { type: 'string' },
      kind: { type: 'string' },
      secret: { type: ['string', 'null'], description: 'The name of the connection secret. `null` when the adapter needs no credential.' },
      status: { type: 'string', enum: ['available', 'unavailable'] },
      lastErrorCode: { type: ['string', 'null'], enum: [...ERROR_CODES, null] },
      lastErrorAt: nullableTimestamp,
      type: { type: ['string', 'null'], enum: ['database', 'storage', null], description: '`null` when the adapter gives no description, for example because it refuses its configuration.' },
      source: {
        type: ['array', 'null'],
        description: 'What the adapter reaches, for example the host and the database. `null` when the adapter does not state it.',
        items: { type: 'object', required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } },
      },
      operations: {
        type: ['array', 'null'],
        description: 'What Zelkova can run. `null` for a storage adapter: Zelkova can list, read, write and delete its files.',
        items: {
          type: 'object',
          required: ['name', 'effect', 'statement'],
          properties: {
            name: { type: 'string' },
            effect: { type: 'string', enum: ['read', 'write'] },
            statement: { type: ['string', 'null'], description: 'What the operation sends, for example its SQL statement.' },
          },
        },
      },
      grants: {
        description: 'What the account of the adapter can access in the source. `unsupported` when the adapter cannot read it.',
        oneOf: [
          {
            type: 'object',
            required: ['status', 'items', 'truncated'],
            properties: {
              status: { type: 'string', enum: ['read'] },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['name', 'rights', 'note'],
                  properties: { name: { type: 'string' }, rights: { type: 'array', items: { type: 'string' } }, note: { type: ['string', 'null'] } },
                },
              },
              truncated: { type: 'boolean', description: 'True when the source has more items than the reply.' },
            },
          },
          { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['unsupported'] } } },
          {
            type: 'object',
            required: ['status', 'errorCode'],
            properties: { status: { type: 'string', enum: ['failed'] }, errorCode: { type: 'string', enum: [...ERROR_CODES] } },
          },
        ],
      },
    },
  },
  Schedule: {
    type: 'object',
    required: ['id', 'name', 'workflow', 'input', 'when', 'runAs', 'missed', 'overlap', 'enabled', 'nextDueAt', 'pausedReason', 'lastRunId', 'managedBy'],
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      workflow: { type: 'string' },
      input: { description: 'The input of each run.' },
      when: {
        description: 'A cron expression of five fields in an IANA time zone, or one firing at a time.',
        oneOf: [
          { type: 'object', required: ['cron', 'timezone'], properties: { cron: { type: 'string' }, timezone: { type: 'string' } } },
          { type: 'object', required: ['at'], properties: { at: timestamp } },
        ],
      },
      runAs: { type: 'string', description: 'The account of each run.' },
      missed: { type: 'string', enum: ['skip', 'catch-up'] },
      overlap: { type: 'string', enum: ['skip', 'queue', 'parallel'] },
      enabled: { type: 'boolean' },
      nextDueAt: nullableTimestamp,
      pausedReason: { type: ['string', 'null'], enum: ['account-suspended', null] },
      lastRunId: { type: ['string', 'null'] },
      managedBy: {
        type: ['string', 'null'],
        enum: ['browser', null],
        description: 'The module that keeps the record. A person changes such a record only through that module.',
      },
      lost: {
        type: 'array',
        items: { type: 'string', enum: ['input'] },
        description: 'The input is lost after zelkova keys reset, and input is null. A change of the schedule then needs a new input. Absent when nothing is lost.',
      },
    },
  },
  ScheduleList: list('Schedule'),
  Firing: {
    type: 'object',
    required: ['dueAt', 'outcome', 'runId', 'errorCode'],
    properties: {
      dueAt: timestamp,
      outcome: { type: 'string', enum: ['started', 'skipped-missed', 'skipped-overlap', 'failed'] },
      runId: { type: ['string', 'null'] },
      errorCode: { type: ['string', 'null'] },
    },
  },
  FiringPage: page('Firing'),
  BrowserConnection: {
    type: 'object',
    description: 'A browser connection. It never holds the session itself.',
    required: ['name', 'adapter', 'origins', 'loginUrl', 'owner', 'status', 'inUse', 'check', 'lastCheck', 'expiredAt', 'session'],
    properties: {
      name: { type: 'string' },
      adapter: { type: 'string' },
      origins: { type: 'array', items: { type: 'string' } },
      loginUrl: { type: 'string' },
      owner: { type: ['string', 'null'] },
      status: { type: 'string', enum: ['needs-login', 'active', 'expired'] },
      inUse: { type: 'boolean', description: 'False when the code no longer declares the connection.' },
      check: {
        type: ['object', 'null'],
        required: ['cron', 'timezone', 'paused'],
        properties: {
          cron: { type: 'string' },
          timezone: { type: 'string' },
          paused: {
            type: 'boolean',
            description: 'True when a suspension of the owner paused the check. A change of the owner or of the check setting turns it on again.',
          },
        },
      },
      lastCheck: { type: ['object', 'null'], required: ['at', 'ok'], properties: { at: timestamp, ok: { type: 'boolean' } } },
      expiredAt: nullableTimestamp,
      session: {
        type: ['object', 'null'],
        required: ['updatedAt', 'updatedBy'],
        properties: { updatedAt: timestamp, updatedBy: { type: ['string', 'null'] } },
      },
    },
  },
  BrowserConnectionList: list('BrowserConnection'),
  SessionFileKey: {
    type: 'object',
    required: ['publicKey', 'expiresAt', 'ticket', 'command'],
    properties: {
      publicKey: { type: 'string', description: 'The X25519 public key, SPKI DER as base64url.' },
      expiresAt: timestamp,
      ticket: { type: 'string', description: 'The ticket of `zelkova-browser login --ticket`. It holds no secret.' },
      command: { type: 'string', description: 'The command line of the login, with the `@zelkovajs/adapter-browser` version of the instance.' },
    },
  },
  OpenApiDocument: { type: 'object', description: 'An OpenAPI 3.1 document.' },
};

const SECURITY_SCHEMES: Json = {
  session: {
    type: 'apiKey',
    in: 'cookie',
    name: SESSION_COOKIE_NAME,
    description:
      'The session cookie of a person who signed in to the console. A request other than GET or HEAD must also send an Origin header that the server allows.',
  },
  bearer: {
    type: 'http',
    scheme: 'bearer',
    description:
      'An OAuth access token for the resource `api`. The metadata of the authorization server is at `/.well-known/oauth-authorization-server`. A chat service adapter sends its `zka_` credential here, with the platform user in the `Zelkova-Platform-User` header.',
  },
};

const ERROR_RESPONSE: Json = {
  description: 'An error, with the error body of the core contracts.',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
};

const IDEMPOTENCY_KEY_PARAMETER: Json = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description:
    'A key of 1 to 255 printable ASCII characters. When a run of the caller already holds the key and the same input, the server answers 200 with that run. Different input gives 409 conflict.',
  schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[ -~]{1,255}$' },
};

/** The JSON Schema of a Zod schema, as a client sends the value. */
function jsonSchemaOf(schema: z.ZodType): Json {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Json;
  delete json['$schema'];
  return json;
}

/** The parameters of the path or of the query, one for each property of the schema. */
function parametersOf(schema: z.ZodObject, place: 'path' | 'query'): Json[] {
  const json = jsonSchemaOf(schema);
  const properties = (json['properties'] ?? {}) as Record<string, Json>;
  const required = new Set((json['required'] ?? []) as string[]);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: place,
    required: place === 'path' || required.has(name),
    schema: property,
  }));
}

function operationIdOf(method: string, path: string): string {
  const words = path.split(/[^A-Za-z0-9]+/).filter((word) => word !== '');
  return [method.toLowerCase(), ...words.map((word) => word[0]!.toUpperCase() + word.slice(1))].join('');
}

function operationOf(route: ApiRoute, doc: RouteDoc): { path: string; method: string; operation: Json } {
  const [method, url] = route.split(' ') as [string, string];
  const path = `/v1${url.replace(/:([A-Za-z]+)/g, '{$1}')}`;
  const parameters = [
    ...(doc.params !== undefined ? parametersOf(doc.params, 'path') : []),
    ...(doc.query !== undefined ? parametersOf(doc.query, 'query') : []),
  ];
  const success: Json =
    doc.response === null
      ? { description: 'Done. The response has no body.' }
      : { description: 'Done.', content: { 'application/json': { schema: { $ref: `#/components/schemas/${doc.response}` } } } };
  const operation: Json = {
    operationId: operationIdOf(method, url),
    summary: doc.summary,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(doc.body !== undefined
      ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchemaOf(doc.body) } } } }
      : {}),
    responses: { [String(doc.status)]: success, '4XX': { $ref: '#/components/responses/Error' }, '5XX': { $ref: '#/components/responses/Error' } },
    ...(doc.session === true ? { security: [{ session: [] }], [SESSION_ONLY_EXTENSION]: true } : {}),
  };
  return { path, method: method.toLowerCase(), operation };
}

/** The path `POST /v1/workflows/<name>/runs` of one workflow, with its input schema. */
function startOperationOf(workflow: StartableWorkflow): Json {
  return {
    operationId: `start-${workflow.name}`,
    summary: `Start a run of ${workflow.name}.`,
    description: workflow.description,
    'x-zelkova-workflow': { name: workflow.name, version: workflow.version },
    parameters: [IDEMPOTENCY_KEY_PARAMETER],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: { type: 'object', required: ['input'], additionalProperties: false, properties: { input: workflow.inputSchema } },
        },
      },
    },
    responses: {
      '202': {
        description: 'The server queued a new run.',
        headers: { Location: { description: 'The path of the run.', schema: { type: 'string' } } },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/RunView' } } },
      },
      '200': {
        description: 'The Idempotency-Key matched a run of the caller. The body is that run.',
        headers: { Location: { description: 'The path of the run.', schema: { type: 'string' } } },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/RunView' } } },
      },
      '4XX': { $ref: '#/components/responses/Error' },
      '5XX': { $ref: '#/components/responses/Error' },
    },
  };
}

/** The routes that a caller may use, by the kind of `Caller.via` and the permissions. */
export function routesFor(via: Caller['via']['kind'], permissions: ReadonlySet<Permission>): ApiRoute[] {
  return (Object.keys(ROUTE_DOCS) as ApiRoute[]).filter((route) => {
    const doc = ROUTE_DOCS[route];
    if (doc.session === true && via !== 'session') return false;
    if (doc.via !== undefined && !doc.via.includes(via)) return false;
    if (doc.administrator === true && !isAdministrator(permissions)) return false;
    return (doc.permissions ?? []).every((permission) => permissions.has(permission));
  });
}

/**
 * Builds the OpenAPI description for the routes and the workflows of one caller.
 * The start route gets one path for each workflow, and no path without a workflow.
 */
export function buildOpenApiDocument(routes: readonly ApiRoute[], workflows: readonly StartableWorkflow[]): OpenApiDocument {
  const paths: Record<string, Json> = {};
  for (const route of routes) {
    if (route === 'POST /workflows/:name/runs') continue;
    const { path, method, operation } = operationOf(route, ROUTE_DOCS[route]);
    paths[path] = { ...paths[path], [method]: operation };
  }
  if (routes.includes('POST /workflows/:name/runs')) {
    for (const workflow of workflows) {
      paths[`/v1/workflows/${workflow.name}/runs`] = { post: startOperationOf(workflow) };
    }
  }
  return {
    openapi: '3.1.1',
    info: {
      title: 'Zelkova web API',
      version: '1',
      description:
        'The web API of this Zelkova application. The document lists only the routes and the workflows that the caller may use.',
    },
    security: [{ session: [] }, { bearer: [] }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    components: { schemas: SCHEMAS, securitySchemes: SECURITY_SCHEMES, responses: { Error: ERROR_RESPONSE } },
  };
}

/**
 * A cache of descriptions. The key is the set of startable workflows and the set of
 * routes, so callers with the same sets share one document.
 */
export function createOpenApiCache(): (routes: readonly ApiRoute[], workflows: readonly StartableWorkflow[]) => OpenApiDocument {
  const cache = new Map<string, OpenApiDocument>();
  return (routes, workflows) => {
    const key = JSON.stringify([routes, workflows.map((workflow) => [workflow.name, workflow.version])]);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const document = buildOpenApiDocument(routes, workflows);
    if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value as string);
    cache.set(key, document);
    return document;
  };
}
