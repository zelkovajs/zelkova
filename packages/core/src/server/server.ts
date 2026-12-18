import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';

import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { REQUEST_ID_HEADER, ZelkovaError, createIdGenerator, noMetrics, standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { Caller, RequestId } from '../contracts/index.js';
import { registerMcp, resolveMcpSettings } from '../mcp/index.js';
import type { McpCall } from '../mcp/index.js';
import { findPendingMigrations } from '../store/index.js';

import { registerApi } from './api.js';
import { webHeaders } from './authenticate.js';
import { classify, errorBody, retryAfterSeconds } from './errors.js';
import { DEFAULT_CONTENT_SECURITY_POLICY, resolveConsoleSettings, resolveServerSettings } from './settings.js';
import type { RunningServer, ServerOptions } from './types.js';

// The core contracts own the header name, because the console reads it.
export { REQUEST_ID_HEADER };

/**
 * The default security headers of SPECS.md, section "Console". The server sends them on
 * each response. The setting `console.csp` can add sources to `content-security-policy`.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': DEFAULT_CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};

/** Headers that belong to one connection. The server does not copy them into the request for identity. */
export const HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'host',
]);

/** The longest path parameter: a chat thread of 256 characters, each with 4 UTF-8 bytes as `%XX`. */
const CHAT_THREAD_URL_MAX = 256 * 12;

function isApiPath(path: string): boolean {
  return path === '/v1' || path.startsWith('/v1/');
}

/** The paths of identity: its endpoints under `/auth` and the OAuth metadata under `/.well-known`. */
function isIdentityPath(path: string): boolean {
  return path.startsWith('/auth/') || path.startsWith('/.well-known/');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function pathOf(request: FastifyRequest): string {
  const at = request.url.indexOf('?');
  return at < 0 ? request.url : request.url.slice(0, at);
}

/**
 * Makes the web server of SPECS.md, section "Entry points". Milestone 1 serves the run
 * endpoints, `GET /v1/me`, the secrets endpoints, identity's `/auth/*`, the health
 * checks and the console's static files. Milestone 3 adds the OAuth metadata of
 * identity under `/.well-known/*`.
 * @throws {ZelkovaError} `invalid_input` if a setting is not valid.
 */
export function createServer(options: ServerOptions): RunningServer {
  const settings = resolveServerSettings(options.settings);
  const consoleSettings = resolveConsoleSettings(options.console);
  const securityHeaders = { ...SECURITY_HEADERS, 'content-security-policy': consoleSettings.contentSecurityPolicy };
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createIdGenerator(clock);
  const out = options.out ?? standardOutput;
  const metrics = options.metrics ?? noMetrics;
  const { identity, store } = options;

  const started = new WeakMap<FastifyRequest, number>();
  const callers = new WeakMap<FastifyRequest, Caller>();
  const mcpCalls = new WeakMap<FastifyRequest, McpCall>();
  const drain = new AbortController();

  const fastify = Fastify({
    logger: false,
    bodyLimit: settings.maxBodyBytes,
    trustProxy: settings.trustProxy,
    requestTimeout: settings.requestTimeoutMs,
    // The server makes each request ID. It does not trust an ID that a client sends.
    requestIdHeader: false,
    genReqId: () => ids('req'),
    // During a shutdown, `/readyz` answers 503 and each other request completes.
    return503OnClosing: false,
    forceCloseConnections: 'idle',
    // A chat thread holds up to 256 characters after decoding. Each character can take
    // 12 characters in the URL, so the default limit of 100 is too small.
    routerOptions: { maxParamLength: CHAT_THREAD_URL_MAX },
  });
  const requestIdOf = (request: FastifyRequest): RequestId => request.id as RequestId;

  // Step 1 of "Handling a web request": the request ID, the timer and the headers of each response.
  fastify.addHook('onRequest', async (request, reply) => {
    started.set(request, clock.now().getTime());
    reply.header(REQUEST_ID_HEADER, request.id);
    reply.headers(securityHeaders);
    const path = pathOf(request);
    if (isApiPath(path) || path === '/healthz' || path === '/readyz') reply.header('cache-control', 'no-store');
  });

  // During a shutdown, each response closes its connection, so that `close` need not wait for idle keep-alive connections.
  fastify.addHook('onSend', async (_request, reply) => {
    if (drain.signal.aborted) reply.header('connection', 'close');
  });

  // One access log line for each request. It holds the route pattern, never the raw
  // path, a query value, a header value or the body. For `/mcp`, it also holds the MCP
  // method and the run ID of a `tasks/*` method, but no other field of the body.
  fastify.addHook('onResponse', async (request, reply) => {
    const start = started.get(request) ?? clock.now().getTime();
    const accountId = callers.get(request)?.accountId;
    const route = request.routeOptions.url ?? '*';
    const durationMs = Math.max(0, clock.now().getTime() - start);
    // The metric takes the same safe labels as the access log, without the request ID and the account ID.
    metrics.httpRequest({ method: request.method, route, status: reply.statusCode, durationMs });
    out(
      JSON.stringify({
        level: 'info',
        module: 'server',
        msg: 'request',
        method: request.method,
        route,
        status: reply.statusCode,
        durationMs,
        requestId: request.id,
        ...(accountId !== undefined ? { accountId } : {}),
        ...mcpCalls.get(request),
      }),
    );
  });

  fastify.setErrorHandler((thrown, request, reply) => {
    const { error, status } = classify(thrown);
    const requestId = requestIdOf(request);
    if (error.code === 'internal') {
      // The caller gets a generic message. The real message goes to the log with the request ID.
      const cause = error.cause instanceof Error ? error.cause : error;
      writeLine(out, 'server', 'error', 'A request failed with an internal error.', {
        requestId,
        error: cause.message,
        stack: cause.stack,
      });
    }
    if (status === 401 && isApiPath(pathOf(request))) reply.header('www-authenticate', 'Bearer');
    if (error.code === 'rate_limited') {
      const seconds = retryAfterSeconds(error);
      if (seconds !== undefined) reply.header('retry-after', String(seconds));
    }
    return reply.code(status).type('application/json; charset=utf-8').send(errorBody(error, requestId));
  });

  const pageTitle = options.builtInConsole === true ? consoleSettings.title : undefined;
  const sendIndex = async (reply: FastifyReply, root: string): Promise<FastifyReply> => {
    if (pageTitle === undefined) return reply.code(200).sendFile('index.html');
    const html = await readFile(join(root, 'index.html'), 'utf8').catch((error: unknown) => {
      // `sendFile` answers 404 for a missing file, so this read does the same.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ZelkovaError('not_found', 'The path does not exist.');
      throw error;
    });
    const title = `<title>${escapeHtml(pageTitle)}</title>`;
    return reply.code(200).type('text/html; charset=utf-8').send(html.replace(/<title>[^<]*<\/title>/, () => title));
  };

  fastify.setNotFoundHandler(async (request: FastifyRequest, reply: FastifyReply) => {
    const path = pathOf(request);
    const page = request.method === 'GET' || request.method === 'HEAD';
    if (options.consoleRoot !== undefined && page && !isApiPath(path) && !isIdentityPath(path)) {
      // The console routes its pages in the browser, so an unknown path gets index.html.
      return sendIndex(reply, options.consoleRoot);
    }
    throw new ZelkovaError('not_found', 'The path does not exist.');
  });

  // Milestone 7: the WebSocket of the login view. The plugin must come before the routes.
  // An input event is small, so a message has at most 64 KiB.
  fastify.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

  fastify.register(
    async (api) => {
      registerApi(api, {
        modules: options,
        origins: settings.origins,
        consoleLinks: consoleSettings.links,
        clock,
        requestIdOf,
        setCaller: (request, caller) => callers.set(request, caller),
        callerOf: (request) => callers.get(request),
        draining: drain.signal,
      });
    },
    { prefix: '/v1' },
  );

  // Identity serves /auth/* and the OAuth metadata under /.well-known/*. It reads the
  // raw body, so this scope parses no body.
  fastify.register(async (auth) => {
    auth.removeAllContentTypeParsers();
    auth.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    const toIdentity = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const headers = webHeaders(request);
      for (const name of HOP_HEADERS) headers.delete(name);
      const body = Buffer.isBuffer(request.body) && request.body.length > 0 ? request.body : undefined;
      const response = await identity.httpHandler(
        new Request(new URL(request.url, `${settings.publicUrl}/`), {
          method: request.method,
          headers,
          ...(body !== undefined ? { body } : {}),
        }),
      );
      reply.code(response.status);
      response.headers.forEach((value, name) => {
        if (name !== 'set-cookie' && name !== 'content-length') reply.header(name, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) reply.header('set-cookie', cookies);
      return reply.send(Buffer.from(await response.arrayBuffer()));
    };
    auth.all('/auth/*', toIdentity);
    auth.all('/.well-known/*', toIdentity);
  });

  // The MCP server of milestone 3. Its scope reads the raw body, as the identity scope does.
  const mcpSettings = resolveMcpSettings(options.mcp);
  fastify.register(async (mcp) => {
    registerMcp(mcp, {
      modules: options,
      publicUrl: settings.publicUrl,
      settings: mcpSettings,
      version: options.version ?? '0.0.0',
      clock,
      out,
      requestIdOf,
      setCaller: (request, caller) => callers.set(request, caller),
      setMcpCall: (request, call) => mcpCalls.set(request, call),
      draining: drain.signal,
    });
  });

  fastify.get('/healthz', async () => ({ status: 'ok' }));

  fastify.get('/readyz', async (_request, reply) => {
    const checks: Record<string, string> = {};
    if (drain.signal.aborted) checks['shutdown'] = 'shutting down';
    else {
      const health = await store.health().catch(() => ({ ok: false, checks: {} }));
      checks['store'] = health.ok ? 'ok' : 'unhealthy';
      if (health.ok && options.contributions !== undefined) {
        const pending = await findPendingMigrations(store.db, options.contributions).catch(() => null);
        const adapters = options.pendingAdapterMigrations?.() ?? [];
        checks['migrations'] = pending === null ? 'unknown' : pending.length === 0 && adapters.length === 0 ? 'ok' : 'pending';
      }
    }
    const ready = Object.values(checks).every((value) => value === 'ok');
    reply.code(ready ? 200 : 503);
    return { status: ready ? 'ready' : 'not ready', checks };
  });

  if (options.consoleRoot !== undefined) {
    const root = options.consoleRoot;
    // An unknown file goes to the not-found handler above, which serves index.html.
    fastify.register(fastifyStatic, { root, wildcard: true });
    // These routes win over the static files, so that index.html always gets the page title.
    if (pageTitle !== undefined) {
      for (const path of ['/', '/index.html']) fastify.get(path, async (_request, reply) => sendIndex(reply, root));
    }
  }

  // Node.js `closeIdleConnections` does not close a connection that has sent no request
  // yet, and `close` stops the timer of `requestTimeout`. An HTTP client can open such a
  // connection and keep it, for example after it aborts a long poll. So the server
  // closes each connection without a request when the shutdown starts.
  const unused = new Set<Socket>();
  fastify.server.on('connection', (socket: Socket) => {
    if (drain.signal.aborted) {
      socket.destroy();
      return;
    }
    unused.add(socket);
    socket.once('close', () => unused.delete(socket));
  });
  fastify.server.on('request', (request: IncomingMessage) => unused.delete(request.socket));

  let closing: Promise<void> | null = null;

  return {
    fastify,

    async listen() {
      await fastify.listen({ port: settings.port, host: options.host ?? '0.0.0.0' });
    },

    close() {
      if (closing !== null) return closing;
      // `/readyz` answers 503 from now, and each long poll ends with the current state.
      drain.abort();
      for (const socket of unused) socket.destroy();
      closing = (async () => {
        // After the grace time, the server closes each connection that is still open.
        const timer = clock.setTimeout(() => fastify.server.closeAllConnections(), settings.shutdownGraceMs);
        try {
          await fastify.close();
        } finally {
          timer.cancel();
        }
      })();
      return closing;
    },
  };
}
