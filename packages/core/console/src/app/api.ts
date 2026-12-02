/**
 * The HTTP client of the console. The console reaches Zelkova only through `/v1` and
 * `/auth`, with the session cookie that the browser keeps. It stores no token.
 */

// A type-only import adds no code to the bundle.
import type { RunView as ContractRunView, StepList, StepView } from '../../../src/contracts/views.js';

/** One step of a run, and the body of `GET /v1/runs/{id}/steps`. The contracts own the types. */
export type { StepList, StepView };

/** The run statuses of the core contracts. */
export const RUN_STATUSES = ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** The statuses after which a run does not change. */
export const FINISHED_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

export function isFinished(status: RunStatus): boolean {
  return FINISHED_STATUSES.includes(status);
}

/** The run view of `GET /v1/runs/{id}`. SPECS.md, section "Router and runs". */
export interface RunView {
  id: string;
  workflow: string;
  workflowVersion: number;
  status: RunStatus;
  trigger: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  result?: unknown;
  error?: { code: string; step: string | null; message: string };
  cancelReason?: string;
  /** The open wait of a waiting run. A caller who may answer it, and is not the starter, sees no `result`. */
  wait?: RunWait;
}

/** The open wait of a run, with its question and the JSON Schema of the answer. The contracts own the type. */
export type RunWait = NonNullable<ContractRunView['wait']>;

/**
 * The cancel reasons that the console names in its message catalog. Each other reason
 * shows as it is, because a starter can give a reason of their own.
 */
export const CANCEL_REASONS = ['user', 'admin', 'account-suspended', 'upgrade'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

/** One item of `GET /v1/workflows`. */
export interface StartableWorkflow {
  name: string;
  description: string;
  version: number;
  inputSchema: Record<string, unknown>;
}

/** The body of `GET /v1/me`. */
export interface Me {
  account: {
    id: string;
    kind: string;
    displayName: string;
    /** A person has an email. A service account has `null`. */
    email: string | null;
    status: string;
    systemRole: string;
    appRoles: readonly string[];
  };
  via: string;
  access: { permissions: string[] };
  /** The `console` settings of the instance. */
  console: { links: readonly ConsoleLink[] };
}

/** One link of `console.links`, which the header shows after Runs. */
export interface ConsoleLink {
  label: string;
  /** A path on the origin of the console, or an `https` URL. The server checked it at startup. */
  href: string;
}

/** One page of `GET /v1/runs`. */
export interface RunPage {
  items: RunView[];
  next?: string;
}

/** The log kinds of the core contracts. */
export const LOG_KINDS = ['request', 'run.state', 'step', 'tool.call', 'model.call', 'wait', 'access.denied', 'admin', 'conflict'] as const;
export type LogKind = (typeof LOG_KINDS)[number];

/** The permission that shows the Logs page. */
export const LOGS_PERMISSION = 'zelkova:logs';

/** The permission that shows the People page. */
export const ACCOUNTS_PERMISSION = 'zelkova:accounts';

/**
 * The system roles, in the order of the invite form: the default `member` first. The
 * console cannot import the list of access management, because that module imports
 * code that the bundle must not hold. The contract test checks this copy.
 */
export const SYSTEM_ROLES = ['member', 'admin', 'owner'] as const;

/** One entry of `GET /v1/admin/logs` and of `GET /v1/runs/<id>/logs`. SPECS.md, section "Core contracts", part "Log entries". */
export interface LogView {
  id: string;
  at: string;
  kind: LogKind;
  requestId?: string;
  runId?: string;
  accountId?: string;
  name?: string;
  outcome: 'ok' | 'error';
  errorCode?: string;
  durationMs?: number;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  meta?: Record<string, string | number | boolean>;
  /** Present only when the reader may see it. */
  data?: unknown;
}

/** One page of `GET /v1/admin/logs` and of `GET /v1/runs/<id>/logs`. */
export interface LogPage {
  items: LogView[];
  next?: string;
}

/** The header that carries the request ID on each response of the web server. */
export const REQUEST_ID_HEADER = 'Zelkova-Request-Id';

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
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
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
  return new ApiError(
    response.status,
    text(inner?.['code']),
    text(inner?.['message']) ?? `The request failed with the status ${response.status}.`,
    record(inner?.['details']),
    requestId,
    path,
  );
}
