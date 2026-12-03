import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode, Server, createMcpHandler } from '@modelcontextprotocol/server';
import type { AuthInfo, CallToolResult, ListToolsResult } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { ZelkovaError, toZelkovaError, writeLine } from '../contracts/index.js';
import type { Caller, Clock, InternalRequest, OutputLine, RequestId, RunView } from '../contracts/index.js';
import { bearerTokenOf, webHeaders } from '../server/authenticate.js';
import { errorBody } from '../server/errors.js';
import type { ErrorBody } from '../server/errors.js';
import type { ServerModules } from '../server/types.js';

import type { McpSettings } from './settings.js';
import { TASKS_EXTENSION, errorResultOf, inputOf, successResultOf, taskOf, toolOf } from './tools.js';
import type { ToolResult } from './tools.js';

/** The path of the MCP endpoint. */
export const MCP_PATH = '/mcp';

/** The modules that the MCP server calls. */
export type McpModules = Pick<ServerModules, 'identity' | 'access' | 'router' | 'runs'>;

export interface McpEndpointOptions {
  modules: McpModules;
  /** `server.publicUrl`, without a trailing slash. */
  publicUrl: string;
  settings: McpSettings;
  /** The version of the application, for the server info of MCP. */
  version: string;
  clock: Clock;
  out: OutputLine;
  /** Returns the request ID that the web server gave to the request. */
  requestIdOf(request: FastifyRequest): RequestId;
  /** Records the caller of a request, for the access log. */
  setCaller(request: FastifyRequest, caller: Caller): void;
  /** Aborts when the web server starts to shut down. A quick-run wait then ends at once. */
  draining: AbortSignal;
}

/** What one MCP request carries from the web server to the server instance of the SDK. */
interface RequestContext {
  caller: Caller;
  requestId: RequestId;
}

/** Headers that belong to one connection. The endpoint does not copy them into the request for the SDK. */
const HOP_HEADERS: ReadonlySet<string> = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade', 'host']);

/**
 * Registers `/mcp`: the MCP server of SPECS.md, section "Entry points", part "4. Behavior".
 * The scope reads the raw body, because the SDK parses and checks the JSON-RPC request.
 */
export function registerMcp(scope: FastifyInstance, options: McpEndpointOptions): void {
  const { modules, publicUrl, settings, clock, out, draining } = options;
  const { identity, access, router, runs } = modules;
  const resourceMetadata = `${publicUrl}/.well-known/oauth-protected-resource/mcp`;

  /** A tool error for an error that leaves a module. An `internal` error goes to the log with its real message. */
  const toolError = (thrown: unknown, requestId: RequestId): ToolResult => {
    const error = toZelkovaError(thrown);
    if (error.code === 'internal') {
      const cause = error.cause instanceof Error ? error.cause : error;
      writeLine(out, 'mcp', 'error', 'An MCP tool call failed with an internal error.', { requestId, error: cause.message, stack: cause.stack });
    }
    return errorResultOf(errorBody(error, requestId));
  };

  /** The tool error of a run that failed. The caller started the run, so the body holds the message. */
  const failedRunResult = (run: RunView, requestId: RequestId): ToolResult => {
    const failure = run.error ?? { code: 'internal' as const, step: null, message: 'The run failed.' };
    const body: ErrorBody = {
      error: {
        code: failure.code,
        message: failure.message,
        requestId,
        runId: run.id,
        ...(failure.step !== null ? { details: { step: failure.step } } : {}),
      },
    };
    return errorResultOf(body);
  };

  /** `runs.settle` for up to `mcp.quickRunWait`. A shutdown ends the wait at once. */
  const settle = async (caller: Caller, run: RunView): Promise<RunView> => {
    if (settings.quickRunWaitMs === 0 || draining.aborted) return run;
    let stop!: () => void;
    const stopped = new Promise<'drained'>((resolve) => {
      stop = () => resolve('drained');
    });
    draining.addEventListener('abort', stop, { once: true });
    try {
      const result = await Promise.race([runs.settle(caller, run.id, settings.quickRunWaitMs), stopped]);
      return result === 'drained' ? runs.get(caller, run.id) : result;
    } finally {
      draining.removeEventListener('abort', stop);
    }
  };

  /** `tools/call`: steps 2 to 4 of SPECS.md. The capability check of step 1 runs before it. */
  const callTool = async (context: RequestContext, name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> => {
    const { caller, requestId } = context;
    return access.scope(async () => {
      let run: RunView;
      try {
        const workflow = (await router.startable(caller)).find((item) => item.name === name);
        const internal: InternalRequest = {
          requestId,
          receivedAt: clock.now().toISOString(),
          trigger: 'mcp',
          caller,
          workflow: name,
          input: inputOf(workflow, args),
        };
        ({ run } = await router.submit(internal));
      } catch (error) {
        return toolError(error, requestId) as CallToolResult;
      }
      let settled = run;
      try {
        settled = await settle(caller, run);
      } catch (error) {
        // The run exists. The client can follow its task, so the call does not fail.
        writeLine(out, 'mcp', 'warn', 'The quick-run wait of an MCP tool call failed.', {
          requestId,
          runId: run.id,
          errorCode: toZelkovaError(error).code,
        });
      }
      if (settled.status === 'succeeded') return successResultOf(settled) as CallToolResult;
      if (settled.status === 'failed') return failedRunResult(settled, requestId) as CallToolResult;
      // The Tasks extension: a `CreateTaskResult`. The SDK has no type for it, so the cast.
      return { resultType: 'task', ...taskOf(settled, publicUrl) } as unknown as CallToolResult;
    });
  };

  /** One server instance of the SDK for each request. Zelkova keeps nothing between requests. */
  const buildServer = (context: RequestContext): Server => {
    const server = new Server(
      { name: 'zelkova', version: options.version },
      {
        capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } },
        // The list depends on the permissions of the caller, so only this client may keep it.
        cacheHints: { 'tools/list': { ttlMs: settings.toolsListTtlMs, cacheScope: 'private' } },
      },
    );
    server.setRequestHandler('tools/list', async () => {
      const startable = await access.scope(() => router.startable(context.caller));
      // `toolOf` always gives `type: "object"`. The SDK types each property of the schema as JSON, so the cast.
      return { tools: startable.map(toolOf) } as unknown as ListToolsResult;
    });
    server.setRequestHandler('tools/call', async (request, ctx) => {
      // The SDK lifts the reserved `_meta` keys off the params, and gives them as the envelope.
      const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
      const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
      if (capabilities?.extensions?.[TASKS_EXTENSION] === undefined) {
        const error = new ZelkovaError(
          'unsupported_client',
          `This server runs each workflow as an MCP task. Use a client that declares the extension ${TASKS_EXTENSION}.`,
        );
        throw new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability, 'Missing required client capability', {
          requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
          ...errorBody(error, context.requestId),
        });
      }
      return callTool(context, request.params.name, request.params.arguments);
    });
    // Seam for #343: `tasks/get`, `tasks/update` and `tasks/cancel` register here, with `taskOf`.
    return server;
  };

  const handler = createMcpHandler(
    ({ authInfo }) => {
      const context = authInfo?.extra?.['zelkova'] as RequestContext | undefined;
      if (context === undefined) throw new ZelkovaError('internal', 'An MCP request reached the SDK without a caller.');
      return buildServer(context);
    },
    {
      legacy: 'reject',
      responseMode: 'json',
      // The SDK reports each refused request here too. The response already tells the client.
      onerror: () => {},
    },
  );
  scope.addHook('onClose', async () => {
    await handler.close();
  });

  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  /** The 401 of SPECS.md: its header starts the OAuth flow of the client. */
  const challenge = (request: FastifyRequest, reply: FastifyReply, message: string): FastifyReply =>
    reply
      .code(401)
      .header('www-authenticate', `Bearer resource_metadata="${resourceMetadata}"`)
      .type('application/json; charset=utf-8')
      .send(errorBody(new ZelkovaError('unauthenticated', message), options.requestIdOf(request)));

  scope.all(MCP_PATH, async (request, reply) => {
    const authorization = request.headers.authorization;
    const token = authorization === undefined ? null : bearerTokenOf(authorization);
    if (token === null) return challenge(request, reply, 'The MCP server needs an OAuth access token for the resource mcp.');
    let caller: Caller;
    try {
      caller = await identity.authenticate.bearer(token, 'mcp');
    } catch (error) {
      if (error instanceof ZelkovaError && error.code === 'unauthenticated') return challenge(request, reply, error.message);
      throw error;
    }
    options.setCaller(request, caller);
    if (request.method !== 'POST') {
      return reply.code(405).header('allow', 'POST').type('application/json; charset=utf-8').send(
        errorBody(new ZelkovaError('invalid_input', 'The MCP server takes one JSON-RPC request in each POST.', { reason: 'method' }), options.requestIdOf(request)),
      );
    }

    const headers = webHeaders(request);
    for (const name of HOP_HEADERS) headers.delete(name);
    const body = Buffer.isBuffer(request.body) && request.body.length > 0 ? request.body : undefined;
    const web = new Request(new URL(MCP_PATH, `${publicUrl}/`), { method: 'POST', headers, ...(body !== undefined ? { body } : {}) });
    const context: RequestContext = { caller, requestId: options.requestIdOf(request) };
    const authInfo: AuthInfo = { token: 'redacted', clientId: caller.via.kind === 'grant' ? caller.via.clientName : '', scopes: [], extra: { zelkova: context } };
    const response = await handler.fetch(web, { authInfo });

    reply.code(response.status);
    response.headers.forEach((value, name) => {
      if (name !== 'content-length') reply.header(name, value);
    });
    return reply.send(Buffer.from(await response.arrayBuffer()));
  });
}

