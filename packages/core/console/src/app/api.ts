/**
 * The HTTP client of the console. The console reaches Zelkova only through `/v1` and
 * `/auth`, with the session cookie that the browser keeps. It stores no token.
 */

// The core contracts own each type and value of the API. A type-only import adds no
// code to the bundle. The value import names `values.ts`, not the contracts entry point,
// because the entry point also holds modules that import packages such as `ulid`. The
// test `test/console/bundle.test.ts` checks that the bundle holds no server module.
import type { RunStatus, RunView } from '../../../src/contracts/views.js';
import { FINISHED_STATUSES, REQUEST_ID_HEADER } from '../../../src/contracts/values.js';

export type { BrowserConnection, BrowserConnectionList, BrowserStatus, IssuedSessionFileKey, LoginViewInput, LoginViewMessage } from '../../../src/contracts/browser.js';
export type { LogPage, LogView, LogKind } from '../../../src/contracts/log.js';
export type { Firing, FiringPage, Schedule, ScheduleInput, ScheduleList } from '../../../src/contracts/schedules.js';
export type {
  AdapterRegistration,
  AdapterRegistrationList,
  ChatAdapterState,
  Budget,
  BudgetList,
  BudgetScope,
  ClientGrant,
  ClientGrantList,
  ConnectionDetails,
  ConnectionList,
  ConnectionView,
  ConsoleLink,
  InstanceView,
  LinkChallenge,
  LinkCode,
  LinkedIdentity,
  LinkedIdentityList,
  LinkStart,
  Me,
  ModelList,
  ModelView,
  RegisteredAdapter,
  RoleHolder,
  RoleList,
  RoleView,
  RotatedAdapterCredential,
  RunPage,
  RunStats,
  RunStatus,
  RunView,
  SecretList,
  SecretReload,
  SecretView,
  SectionList,
  SectionView,
  SectionWait,
  StartableWorkflow,
  StepList,
  StepView,
  SystemInfo,
  ToolsDescription,
  UsageReport,
  UsageRow,
  WorkflowDiagram,
} from '../../../src/contracts/views.js';
export type { CancelReason } from '../../../src/contracts/values.js';
export {
  ACCOUNTS_PERMISSION,
  ADAPTERS_PERMISSION,
  ADMINS_PERMISSION,
  BUDGET_LIMIT_MAX,
  BUDGET_SCOPES,
  CANCEL_REASONS,
  FINISHED_STATUSES,
  LOGS_PERMISSION,
  LOG_KINDS,
  MODELS_PERMISSION,
  REQUEST_ID_HEADER,
  ROLES_PERMISSION,
  RUN_STATUSES,
  SCHEDULES_PERMISSION,
  SECRETS_PERMISSION,
  SYSTEM_ROLES,
  USAGE_GROUPS,
  isAdministrator,
} from '../../../src/contracts/values.js';

/** The open wait of a run, with its question and the JSON Schema of the answer. */
export type RunWait = NonNullable<RunView['wait']>;

export function isFinished(status: RunStatus): boolean {
  return FINISHED_STATUSES.includes(status);
}

/** The longest time that the console waits for `Retry-After` before it sends a request again. */
export const MAX_RETRY_AFTER_MS = 60_000;

/** A response of the API that is not a success. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    /** The HTTP status. 0 means that no response arrived. */
    readonly status: number,
    /** The error code of the core contracts, if the body has one. */
    readonly code: string | undefined,
    message: string,
    readonly details: Readonly<Record<string, unknown>> | undefined,
    readonly requestId: string | undefined,
    /** The path of the request, for example `/v1/runs`. */
    readonly path: string,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** More request headers, for example `Idempotency-Key`. A retry after a `429` sends them again. */
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  fetch: typeof fetch;
  /** Waits for the time. The tests give a fake. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ApiClient {
  /**
   * Sends one request and returns the JSON body. A `429` waits for `Retry-After` and
   * sends the request once more. A second `429` becomes an `ApiError`.
   * @throws {ApiError} for each status that is not 2xx, and with status 0 if no response arrived.
   */
  request<T>(path: string, options?: RequestOptions): Promise<T>;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** The milliseconds of a `Retry-After` header in seconds. A value that is not valid gives 1 second. */
export function retryAfterMs(header: string | null): number {
  const seconds = header === null ? Number.NaN : Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return 1_000;
  return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const sleep = options.sleep ?? defaultSleep;

  const send = async (path: string, request: RequestOptions): Promise<Response> => {
    const headers: Record<string, string> = { ...request.headers, accept: 'application/json' };
    const init: RequestInit = { method: request.method ?? 'GET', headers, credentials: 'same-origin' };
    if (request.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(request.body);
    }
    if (request.signal !== undefined) init.signal = request.signal;
    try {
      return await options.fetch(path, init);
    } catch (error) {
      if (request.signal?.aborted) throw error;
      throw new ApiError(0, undefined, 'No response arrived.', undefined, undefined, path);
    }
  };

  return {
    async request<T>(path: string, request: RequestOptions = {}): Promise<T> {
      let response = await send(path, request);
      if (response.status === 429) {
        await sleep(retryAfterMs(response.headers.get('retry-after')), request.signal);
        response = await send(path, request);
      }
      if (response.ok) {
        if (response.status === 204) return undefined as T;
        const text = await response.text();
        return (text === '' ? undefined : JSON.parse(text)) as T;
      }
      throw await errorOf(response, path);
    },
  };
}

/** Reads the error body of `/v1`, and the different error body of `/auth`. */
async function errorOf(response: Response, path: string): Promise<ApiError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const outer = record(body);
  const inner = record(outer?.['error']) ?? outer;
  const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
  const requestId = text(inner?.['requestId']) ?? response.headers.get(REQUEST_ID_HEADER) ?? undefined;
  // An OAuth error of `/auth/oauth2` has the body `{ "error", "error_description" }` of RFC 6749.
  const oauthCode = text(outer?.['error']);
  return new ApiError(
    response.status,
    text(inner?.['code']) ?? oauthCode,
    text(inner?.['message']) ?? text(outer?.['error_description']) ?? `The request failed with the status ${response.status}.`,
    record(inner?.['details']),
    requestId,
    path,
  );
}
