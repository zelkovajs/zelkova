import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext } from '@zelkovajs/adapter-kit/contracts';

// The three adapters of this package reach one outside system: the example service.
// The service has an HTTP API with a key-value store, a file store and a model. This
// file holds the client that all three adapters use.

/** The configuration that each adapter of this package takes. */
export interface ServiceConfig {
  /** The base URL of the service API, for example `https://api.example.com`. */
  baseUrl: string;
  /** The name of the stored secret that holds the API key. */
  credentials?: string;
}

/** One request to the service API. */
export interface ServiceRequest {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE';
  /** The path and the query, for example `/v1/kv/greeting`. */
  path: string;
  body?: Uint8Array | string;
  contentType?: string;
}

/** The longest time that `open` waits for the service. */
const OPEN_TIMEOUT_MS = 10_000;

/** A client of the service API with one API key. */
export class ServiceClient {
  private constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  // #region open
  /**
   * Makes a client, and checks the API key with one request. So a rejected key fails
   * here, and not at the first call.
   * @throws {ZelkovaError} `source_unavailable` if the key is missing, the service
   *   rejects it, or the service does not answer.
   */
  static async open(config: ServiceConfig, credential: string | null): Promise<ServiceClient> {
    if (credential === null || credential === '') {
      throw new ZelkovaError('source_unavailable', 'The example service has no API key.', { reason: 'credential_missing' });
    }
    const client = new ServiceClient(config.baseUrl.replace(/\/+$/, ''), credential);
    const ctx: AdapterCallContext = { signal: AbortSignal.timeout(OPEN_TIMEOUT_MS), idempotencyKey: 'open' };
    try {
      await client.send({ method: 'GET', path: '/v1/me' }, ctx);
    } catch (error) {
      const mapped = error as ZelkovaError;
      // A failed `open` makes the adapter unavailable. Report each failure as `source_unavailable`.
      if (mapped.code === 'source_unavailable') throw mapped;
      throw new ZelkovaError('source_unavailable', `The example service did not open: ${mapped.message}`, {
        reason: mapped.details?.reason ?? mapped.code,
      }, { cause: error });
    }
    return client;
  }
  // #endregion open

  // #region send
  /**
   * Sends one request. It sends the idempotency key with each request that changes
   * data, so the service runs a repeated request only once.
   * @throws {ZelkovaError} for each status that is not 2xx. An aborted signal stops the
   *   request, and the call fails with the reason of the signal or with `cancelled`.
   */
  async send(request: ServiceRequest, ctx: AdapterCallContext): Promise<Response> {
    if (ctx.signal.aborted) throw abortError(ctx.signal);
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
    if (request.contentType !== undefined) headers['content-type'] = request.contentType;
    if (request.method !== 'GET') headers['idempotency-key'] = ctx.idempotencyKey;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${request.path}`, {
        method: request.method,
        headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal: ctx.signal,
      });
    } catch (error) {
      if (ctx.signal.aborted) throw abortError(ctx.signal);
      throw new ZelkovaError('source_unavailable', 'The example service cannot be reached.', { reason: 'unreachable' }, { cause: error });
    }
    if (!response.ok) throw await toZelkovaError(response);
    return response;
  }
  // #endregion send

  /** Sends one request, and reads the JSON body of the reply. */
  async json(request: ServiceRequest, ctx: AdapterCallContext): Promise<unknown> {
    const response = await this.send(request, ctx);
    return readBody(response, ctx, () => response.json());
  }

  /** Sends one request, and reads the bytes of the reply. */
  async bytes(request: ServiceRequest, ctx: AdapterCallContext): Promise<{ response: Response; body: Uint8Array }> {
    const response = await this.send(request, ctx);
    const body = await readBody(response, ctx, async () => new Uint8Array(await response.arrayBuffer()));
    return { response, body };
  }
}

/** Reads the body of a reply. An abort or a broken reply fails with a Zelkova error. */
async function readBody<T>(response: Response, ctx: AdapterCallContext, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (ctx.signal.aborted) throw abortError(ctx.signal);
    throw new ZelkovaError('source_unavailable', 'The example service sent a reply that Zelkova cannot read.', { reason: 'bad_reply' }, { cause: error });
  }
}

// #region errors
/**
 * Maps a failed reply of the service to a Zelkova error. The message holds no API key
 * and no input value, because the instance stores and shows error messages.
 */
export async function toZelkovaError(response: Response): Promise<ZelkovaError> {
  const body = (await response.json().catch(() => null)) as { error?: { type?: string } } | null;
  const type = body?.error?.type;
  const status = response.status;
  const details = { status, ...(type !== undefined ? { reason: type } : {}) };
  if (status === 401) {
    return new ZelkovaError('source_unavailable', 'The example service rejected the API key.', { status, reason: 'credential_rejected' });
  }
  if (status === 403) {
    return new ZelkovaError('source_unavailable', 'The example service refused the API key for this call.', { status, reason: 'permission_refused' });
  }
  if (status === 404) return new ZelkovaError('not_found', 'The example service did not find the record.', details);
  if (status === 409) return new ZelkovaError('conflict', 'The example service reported a conflict.', details);
  if (status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    const retryAfter = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
    return new ZelkovaError('rate_limited', 'The example service limited the rate of calls.', {
      status,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }
  if (status >= 500) return new ZelkovaError('source_unavailable', `The example service failed with status ${status}.`, details);
  if (status === 400 || status === 413 || status === 422) {
    return new ZelkovaError('invalid_input', 'The example service refused the request.', details);
  }
  return new ZelkovaError('internal', `The example service failed with status ${status}.`, details);
}

/** The error of an aborted call: the reason of the signal if it is a Zelkova error, else `cancelled`. */
export function abortError(signal: AbortSignal): ZelkovaError {
  const reason: unknown = signal.reason;
  if (reason instanceof ZelkovaError) return reason;
  return new ZelkovaError('cancelled', 'The call stopped because its signal aborted.', undefined, { cause: reason });
}
// #endregion errors
