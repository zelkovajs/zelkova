import { z } from 'zod';

import { DatabaseAdapter, ZelkovaError, isZodSchema, parseDuration } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, AdapterDescription, AdapterOperation, ConfiguredAdapter, DataAdapter, Duration } from '@zelkovajs/adapter-kit/contracts';

import { toHttpError } from './errors.js';
import { OAuthTokenSource } from './oauth.js';
import type { OAuthClient } from './oauth.js';
import { compilePath, expandPath } from './path.js';
import type { CompiledPath } from './path.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A value of a fixed query field. */
export type HttpQueryConstant = string | number | boolean;

/**
 * One named, reviewed request to the API.
 *
 * Each key of `input` goes to one place: the path, the query or the JSON body. A
 * `:name` in `path` sends the field `name` in the path. `query` and `body` list the
 * other fields.
 */
export interface HttpOperation {
  method: HttpMethod;
  /** A path template below `baseUrl`, for example `/customers/:id`. */
  path: string;
  /** A `z.object` schema. */
  input: z.ZodTypeAny;
  /** If it is given, the adapter checks the parsed JSON body of the reply against it. */
  output?: z.ZodTypeAny;
  effect: 'read' | 'write';
  /** The input fields that go to the query. */
  query?: readonly string[];
  /** The input fields that go to the JSON body. A `GET` operation has no body. */
  body?: readonly string[];
  /**
   * Query fields with a fixed value, for example a project ID. The adapter adds them
   * to each request, and a caller cannot change them. An input field with the same
   * name is a startup error.
   */
  fixedQuery?: Readonly<Record<string, HttpQueryConstant>>;
}

export type HttpOperations = Record<string, HttpOperation>;

/** The configuration of the HTTP API adapter. */
export interface HttpConfig {
  /** The fixed base URL, for example `https://api.example.com/v1`. Each operation path goes below it. */
  baseUrl: string;
  /**
   * The name of the stored secret `connection.<credentials>`. The secret holds a bearer
   * token, or JSON `{ "header": "...", "value": "..." }` for a different header.
   * With `oauth`, the secret holds JSON `{ "clientId", "clientSecret", "refreshToken" }`.
   * Without `credentials`, the adapter sends no credential.
   */
  credentials?: string;
  /**
   * The OAuth settings of an API that accepts only a short-lived access token. The
   * adapter gets the access token from the refresh token of the secret.
   */
  oauth?: HttpOAuthConfig;
  /** The longest time of one request, with the reply body. Default `30s`. */
  timeout?: Duration;
  operations: HttpOperations;
}

/** The OAuth settings of `HttpConfig`. */
export interface HttpOAuthConfig {
  /**
   * The fixed URL of the token endpoint, for example `https://oauth2.googleapis.com/token`.
   * The URL is in the code, not in the secret. So a person who can change the secret
   * cannot send the refresh token to a different host.
   */
  tokenUrl: string;
}

interface CompiledOperation {
  spec: AdapterOperation;
  /** The request for the console: the method and the path, with no value of a query. */
  request: string;
  method: HttpMethod;
  path: CompiledPath;
  query: readonly string[];
  body: readonly string[] | null;
  fixedQuery: ReadonlyArray<readonly [string, string]>;
}

/** The header of the credential, after `open`. */
interface AuthHeader {
  name: string;
  value: string;
}

const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** A header name: a token of RFC 9110. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** A header value: visible characters, spaces and tabs only. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]+$/;

const configSchema = z.object({
  baseUrl: z.string().min(1),
  credentials: z.string().optional(),
  oauth: z.object({ tokenUrl: z.string().min(1) }).optional(),
  timeout: z.string().optional(),
  operations: z.record(z.string(), z.unknown()),
});

/**
 * A database adapter that sends named, reviewed requests to one REST API.
 *
 * The base URL is fixed. The adapter URL-encodes each path value, so an operation
 * cannot reach a different host or a path outside the base URL. The constructor checks
 * each operation, and it refuses to start on a problem.
 */
@DatabaseAdapter({ kind: 'http' })
export class HttpApiAdapter implements DataAdapter {
  /** Added by `@DatabaseAdapter`. Returns the adapter for the `adapters` of the application module. */
  declare static configure: (config: HttpConfig) => ConfiguredAdapter;

  readonly #base: URL;
  readonly #timeoutMs: number;
  readonly #compiled: ReadonlyMap<string, CompiledOperation>;
  readonly #operations: Readonly<Record<string, AdapterOperation>>;
  readonly #tokenUrl: URL | null;
  /** `undefined` before `open`. `null` after `open` without a credential. */
  #auth: AuthHeader | OAuthTokenSource | null | undefined = undefined;

  constructor(config: HttpConfig) {
    const problems: string[] = [];
    const parsed = configSchema.safeParse(config);
    if (!parsed.success) {
      problems.push(...parsed.error.issues.map((issue) => `The setting "${issue.path.join('.')}" is not valid: ${issue.message}`));
    }
    const base = parseBaseUrl(config?.baseUrl, problems);
    const tokenUrl = config?.oauth === undefined ? null : parseTokenUrl(config.oauth?.tokenUrl, problems);
    let timeoutMs = 30_000;
    if (config?.timeout !== undefined) {
      try {
        timeoutMs = parseDuration(config.timeout);
        if (timeoutMs < 1) problems.push('The setting "timeout" must be longer than 0ms.');
      } catch (error) {
        problems.push((error as Error).message);
      }
    }

    const compiled = new Map<string, CompiledOperation>();
    for (const [name, operation] of Object.entries(config?.operations ?? {})) {
      const result = compileOperation(name, operation);
      if ('problems' in result) problems.push(...result.problems);
      else compiled.set(name, result);
    }

    if (problems.length > 0 || base === null || (config.oauth !== undefined && tokenUrl === null)) {
      throw new ZelkovaError('invalid_input', `The HTTP API adapter has problems:\n- ${problems.join('\n- ')}`, { problems });
    }
    this.#base = base;
    this.#tokenUrl = tokenUrl;
    this.#timeoutMs = timeoutMs;
    this.#compiled = compiled;
    this.#operations = Object.freeze(Object.fromEntries([...compiled].map(([name, op]) => [name, op.spec])));
  }

  operations(): Readonly<Record<string, AdapterOperation>> {
    return this.#operations;
  }

  /** The description leaves out each fixed query value, because such a value can be a key of the API. */
  describe(): AdapterDescription {
    return {
      source: [
        { name: 'Base URL', value: this.#base.href },
        ...(this.#tokenUrl === null ? [] : [{ name: 'Token URL', value: `${this.#tokenUrl.origin}${this.#tokenUrl.pathname}` }]),
      ],
      statements: Object.fromEntries([...this.#compiled].map(([name, operation]) => [name, operation.request])),
    };
  }

  /**
   * Reads the credential. It sends no request, because an API has no common request
   * that checks a credential. The API rejects a wrong credential at the first call.
   * With `oauth`, the first call also gets the first access token.
   * @throws {ZelkovaError} with the code `source_unavailable` and the reason
   *   `credential_invalid` if the credential is empty, or if its JSON form is not valid.
   *   With `oauth`, the credential must be the OAuth form, and without `oauth` it must not be.
   */
  async open(credential: string | null): Promise<void> {
    if (this.#tokenUrl === null) {
      this.#auth = parseCredential(credential);
      return;
    }
    const client = parseOAuthCredential(credential);
    this.#auth = client === null ? null : new OAuthTokenSource(this.#tokenUrl, client, this.#timeoutMs);
  }

  async close(): Promise<void> {
    this.#auth = undefined;
  }

  /**
   * Sends the request of one listed operation, and returns the parsed JSON body of the
   * reply. An empty body is `null`.
   * @throws {ZelkovaError} with the code `internal` for an operation that the adapter
   *   does not list. The adapter then sends no request.
   */
  async execute(operation: string, input: unknown, ctx: AdapterCallContext): Promise<unknown> {
    const compiled = this.#compiled.get(operation);
    if (compiled === undefined) {
      throw new ZelkovaError('internal', `The HTTP API adapter does not list the operation "${operation}".`, { operation });
    }
    const parsed = compiled.spec.input.safeParse(input);
    if (!parsed.success) {
      throw new ZelkovaError('invalid_input', `The input of the HTTP operation "${operation}" is not valid:\n${z.prettifyError(parsed.error)}`, {
        operation,
      });
    }
    const auth = this.#auth;
    if (auth === undefined) throw new ZelkovaError('internal', 'The HTTP API adapter is not open.', { operation });
    if (ctx.signal.aborted) throw abortError(ctx.signal, operation);

    const data = (parsed.data ?? {}) as Record<string, unknown>;
    const url = this.#url(operation, compiled, data);
    const headers = new Headers({ accept: 'application/json' });
    if (auth !== null && !(auth instanceof OAuthTokenSource)) headers.set(auth.name, auth.value);
    if (compiled.spec.effect === 'write') headers.set('idempotency-key', ctx.idempotencyKey);
    let body: string | undefined;
    if (compiled.body !== null) {
      body = JSON.stringify(Object.fromEntries(compiled.body.filter((field) => data[field] !== undefined).map((field) => [field, data[field]])));
      headers.set('content-type', 'application/json');
    }

    let reply: { status: number; replyHeaders: Headers; text: string };
    if (auth instanceof OAuthTokenSource) {
      const token = await accessToken(auth, operation, ctx.signal);
      headers.set('authorization', `Bearer ${token.value}`);
      reply = await this.#send(operation, url, { method: compiled.method, headers, body }, ctx.signal);
      // The API can reject a cached token before its expiry, for example after a revocation.
      // The adapter then gets a new token once, and sends the request once again.
      if (reply.status === 401 && token.cached) {
        auth.invalidate(token.value);
        const next = await accessToken(auth, operation, ctx.signal);
        headers.set('authorization', `Bearer ${next.value}`);
        reply = await this.#send(operation, url, { method: compiled.method, headers, body }, ctx.signal);
      }
    } else {
      reply = await this.#send(operation, url, { method: compiled.method, headers, body }, ctx.signal);
    }
    const { status, replyHeaders, text } = reply;
    if (status < 200 || status >= 300) throw toHttpError(operation, status, replyHeaders);

    let result: unknown = null;
    if (text.trim() !== '') {
      try {
        result = JSON.parse(text);
      } catch (cause) {
        throw new ZelkovaError('internal', `The HTTP operation "${operation}" got a reply that is not JSON.`, { operation, status, reason: 'bad_reply' }, { cause });
      }
    }
    if (compiled.spec.output !== undefined && !compiled.spec.output.safeParse(result).success) {
      throw new ZelkovaError('internal', `The reply of the HTTP operation "${operation}" does not match its output schema.`, {
        operation,
        status,
        reason: 'output_mismatch',
      });
    }
    return result;
  }

  /** Makes the URL of one call. The URL stays below the base URL. */
  #url(operation: string, compiled: CompiledOperation, data: Readonly<Record<string, unknown>>): URL {
    const path = expandPath(compiled.path, data);
    if (!path.ok) {
      throw new ZelkovaError('invalid_input', `The path field "${path.field}" of the HTTP operation "${operation}" has no valid value.`, {
        operation,
        field: path.field,
      });
    }
    const basePath = this.#base.pathname.replace(/\/+$/, '');
    const url = new URL(`${this.#base.origin}${basePath}${path.path}`);
    // The checks of the path template and of each value keep the URL below the base URL. This check is a second guard.
    if (url.origin !== this.#base.origin || !url.pathname.startsWith(`${basePath}/`)) {
      throw new ZelkovaError('internal', `The HTTP operation "${operation}" made a URL outside the base URL.`, { operation });
    }
    for (const [name, value] of compiled.fixedQuery) url.searchParams.append(name, value);
    for (const field of compiled.query) {
      const values = queryValues(data[field]);
      if (values === null) {
        throw new ZelkovaError('invalid_input', `The query field "${field}" of the HTTP operation "${operation}" is not a string, a number, a boolean or a list of them.`, {
          operation,
          field,
        });
      }
      for (const value of values) url.searchParams.append(field, value);
    }
    return url;
  }

  /** Sends one request, and reads the reply body. An abort or the timeout stops the request and the read. */
  async #send(
    operation: string,
    url: URL,
    init: { method: HttpMethod; headers: Headers; body: string | undefined },
    signal: AbortSignal,
  ): Promise<{ status: number; replyHeaders: Headers; text: string }> {
    const controller = new AbortController();
    let timedOut = false;
    // Node.js runs a timer above 2^31 - 1 ms after 1 ms, so a longer timeout waits that long (#808).
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.min(this.#timeoutMs, 2 ** 31 - 1));
    const onAbort = (): void => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      // The base URL is fixed, so the adapter does not follow a redirect to a different URL.
      const response = await fetch(url, { ...init, signal: controller.signal, redirect: 'manual' });
      const text = await response.text();
      return { status: response.status, replyHeaders: response.headers, text };
    } catch (cause) {
      if (signal.aborted) throw abortError(signal, operation);
      if (timedOut) {
        throw new ZelkovaError('timeout', `The HTTP operation "${operation}" did not end in ${this.#timeoutMs}ms.`, { operation }, { cause });
      }
      // The cause can name the host, but not the path, the query or a header.
      throw new ZelkovaError('source_unavailable', `The HTTP operation "${operation}" cannot reach the API.`, { operation, reason: 'unreachable' }, { cause });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** Gets an access token for one call. An abort of the signal gives the abort error of the call. */
async function accessToken(source: OAuthTokenSource, operation: string, signal: AbortSignal): Promise<{ value: string; cached: boolean }> {
  try {
    return await source.token(signal);
  } catch (error) {
    if (signal.aborted) throw abortError(signal, operation);
    throw error;
  }
}

/** The error of an aborted call: the reason of the signal if it is a Zelkova error, else `cancelled`. */
function abortError(signal: AbortSignal, operation: string): ZelkovaError {
  const reason: unknown = signal.reason;
  if (reason instanceof ZelkovaError) return reason;
  return new ZelkovaError('cancelled', `The HTTP operation "${operation}" stopped because its signal aborted.`, { operation });
}

function parseBaseUrl(value: unknown, problems: string[]): URL | null {
  if (typeof value !== 'string' || value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`The setting "baseUrl" is not a URL: "${value}".`);
    return null;
  }
  const before = problems.length;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') problems.push('The setting "baseUrl" must use https or http.');
  if (url.username !== '' || url.password !== '') problems.push('The setting "baseUrl" must not hold a user or a password. Use "credentials".');
  if (url.search !== '' || url.hash !== '') problems.push('The setting "baseUrl" must not hold a query or a fragment. Use "fixedQuery".');
  return problems.length === before ? url : null;
}

/** The error of a stored credential that is not valid. The text quotes no part of the credential. */
const invalidCredential = (text: string): ZelkovaError =>
  new ZelkovaError('source_unavailable', `The credential of the HTTP API adapter is not valid: ${text}`, { reason: 'credential_invalid' });

/** The keys of the OAuth form of the credential. */
const OAUTH_KEYS = ['clientId', 'clientSecret', 'refreshToken'] as const;

/** Reads the stored credential: a bearer token, or JSON `{ header, value }`. */
function parseCredential(credential: string | null): AuthHeader | null {
  if (credential === null) return null;
  const invalid = invalidCredential;
  const trimmed = credential.trim();
  if (trimmed === '') throw invalid('it is empty.');
  if (trimmed.startsWith('{')) {
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw invalid('it starts with "{", and it is not JSON.');
    }
    // JSON with "header" is the header form. Extra keys do not change that form.
    if (typeof value === 'object' && value !== null && !('header' in value) && OAUTH_KEYS.some((key) => key in value)) {
      throw invalid('it is the OAuth form, and the adapter configuration has no "oauth".');
    }
    const { header, value: secret } = (value ?? {}) as { header?: unknown; value?: unknown };
    if (typeof header !== 'string' || !HEADER_NAME.test(header)) throw invalid('the JSON form needs a "header" with a valid header name.');
    if (typeof secret !== 'string' || !HEADER_VALUE.test(secret)) throw invalid('the JSON form needs a "value" with a valid header value.');
    return { name: header, value: secret };
  }
  if (!HEADER_VALUE.test(trimmed)) throw invalid('the token holds a character that a header cannot hold.');
  return { name: 'authorization', value: `Bearer ${trimmed}` };
}

/** Reads the stored credential of an adapter with `oauth`: JSON `{ clientId, clientSecret, refreshToken }`. */
function parseOAuthCredential(credential: string | null): OAuthClient | null {
  if (credential === null) return null;
  const trimmed = credential.trim();
  if (trimmed === '') throw invalidCredential('it is empty.');
  const form = 'the adapter configuration has "oauth", so the credential must be JSON { "clientId", "clientSecret", "refreshToken" }.';
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw invalidCredential(form);
  }
  if (typeof value !== 'object' || value === null) throw invalidCredential(form);
  const record = value as Record<string, unknown>;
  for (const key of OAUTH_KEYS) {
    const item = record[key];
    if (typeof item !== 'string' || item === '') throw invalidCredential(`${form} The value "${key}" is missing or empty.`);
  }
  return { clientId: record['clientId'] as string, clientSecret: record['clientSecret'] as string, refreshToken: record['refreshToken'] as string };
}

/** Reads `oauth.tokenUrl`. The URL holds no user, no password and no fragment. */
function parseTokenUrl(value: unknown, problems: string[]): URL | null {
  if (typeof value !== 'string' || value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`The setting "oauth.tokenUrl" is not a URL: "${value}".`);
    return null;
  }
  const before = problems.length;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') problems.push('The setting "oauth.tokenUrl" must use https or http.');
  if (url.username !== '' || url.password !== '') problems.push('The setting "oauth.tokenUrl" must not hold a user or a password.');
  if (url.hash !== '') problems.push('The setting "oauth.tokenUrl" must not hold a fragment.');
  return problems.length === before ? url : null;
}

/** The text values of one query field, or `null` for a value that a query cannot hold. `undefined` and `null` send nothing. */
function queryValues(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  const one = (item: unknown): string | null => {
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'bigint' || typeof item === 'boolean') return String(item);
    if (item instanceof Date) return item.toISOString();
    return null;
  };
  const items = Array.isArray(value) ? value : [value];
  const texts = items.map(one);
  return texts.every((text): text is string => text !== null) ? texts : null;
}

function compileOperation(name: string, operation: unknown): CompiledOperation | { problems: string[] } {
  const op = operation as Partial<HttpOperation> | null;
  const problems: string[] = [];
  const label = `The operation "${name}"`;
  if (typeof op?.method !== 'string' || !METHODS.has(op.method)) problems.push(`${label} has no method: use ${[...METHODS].join(', ')}.`);
  if (typeof op?.path !== 'string') problems.push(`${label} has no path.`);
  if (!isZodSchema(op?.input)) problems.push(`${label} has no input schema.`);
  if (op?.output !== undefined && !isZodSchema(op.output)) problems.push(`${label} has an output that is not a schema.`);
  if (op?.effect !== 'read' && op?.effect !== 'write') problems.push(`${label} has no effect: use 'read' or 'write'.`);
  const lists = { query: op?.query, body: op?.body };
  for (const [key, list] of Object.entries(lists)) {
    if (list !== undefined && (!Array.isArray(list) || !list.every((item) => typeof item === 'string'))) problems.push(`${label} has a "${key}" that is not a list of field names.`);
  }
  const fixed = op?.fixedQuery;
  const fixedOk =
    fixed === undefined ||
    (typeof fixed === 'object' && fixed !== null && Object.values(fixed).every((value) => ['string', 'number', 'boolean'].includes(typeof value)));
  if (!fixedOk) problems.push(`${label} has a "fixedQuery" that is not an object of strings, numbers and booleans.`);
  if (problems.length > 0) return { problems };

  const spec = op as HttpOperation;
  const path = compilePath(spec.path);
  if (!path.ok) return { problems: path.problems.map((problem) => `${label}: ${problem}`) };
  const shape = objectShape(spec.input);
  if (shape === null) return { problems: [`${label} has an input schema that is not a z.object.`] };

  const query = spec.query ?? [];
  const body = spec.body ?? null;
  if (body !== null && spec.method === 'GET') problems.push(`${label} is a GET request, and a GET request has no body.`);
  const fields = Object.keys(shape);
  const places = new Map<string, string[]>();
  const place = (field: string, where: string): void => {
    places.set(field, [...(places.get(field) ?? []), where]);
  };
  path.path.fields.forEach((field) => place(field, 'the path'));
  query.forEach((field) => place(field, 'the query'));
  (body ?? []).forEach((field) => place(field, 'the body'));
  for (const [field, where] of places) {
    if (!fields.includes(field)) problems.push(`${label} sends the field "${field}" in ${where.join(' and ')}, and the input schema has no such key.`);
    else if (where.length > 1) problems.push(`${label} sends the field "${field}" in ${where.join(' and ')}. Send each field in one place.`);
  }
  for (const field of fields) {
    if (!places.has(field)) problems.push(`${label} does not send the input field "${field}". Put it in the path, "query" or "body".`);
  }
  const fixedQuery = Object.entries(spec.fixedQuery ?? {}).map(([key, value]) => [key, String(value)] as const);
  for (const [key] of fixedQuery) {
    if (fields.includes(key)) problems.push(`${label} has the fixed query field "${key}", and its input schema has a field with the same name.`);
  }
  if (problems.length > 0) return { problems };

  return {
    spec: { input: spec.input, ...(spec.output === undefined ? {} : { output: spec.output }), effect: spec.effect },
    request: `${spec.method} ${spec.path}`,
    method: spec.method,
    path: path.path,
    query,
    body,
    fixedQuery,
  };
}

/** The keys of a `z.object` schema, or `null` for each other schema. */
function objectShape(schema: z.ZodTypeAny): Record<string, unknown> | null {
  const def = (schema as { _zod?: { def?: { type?: unknown } } })._zod?.def;
  if (def?.type !== 'object') return null;
  return (schema as unknown as z.ZodObject).shape;
}
