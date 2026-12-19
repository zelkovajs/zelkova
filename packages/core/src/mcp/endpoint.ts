import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode, Server, createMcpHandler } from '@modelcontextprotocol/server';
import type { AuthInfo, CallToolResult, ListToolsResult } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ZelkovaError, hasIdPrefix, toZelkovaError, writeLine } from '../contracts/index.js';
import type { Caller, Clock, InternalRequest, OutputLine, RequestId, RunId, RunView } from '../contracts/index.js';
import { bearerTokenOf, webHeaders } from '../server/authenticate.js';
import { errorBody } from '../server/errors.js';
import { HOP_HEADERS } from '../server/server.js';
import type { ErrorBody } from '../server/errors.js';
import type { ServerModules } from '../server/types.js';

import type { McpSettings } from './settings.js';
import { TASKS_EXTENSION, answerOf, consoleLinkOf, detailedTaskOf, errorResultOf, inputOf, successResultOf, taskOf, toolOf } from './tools.js';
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
  /** Records the MCP method of a request, for the access log. */
  setMcpCall(request: FastifyRequest, call: McpCall): void;
  /** Aborts when the web server starts to shut down. A quick-run wait then ends at once. */
  draining: AbortSignal;
}

/**
 * The fields of an MCP request that the access log holds. They never include the
 * arguments of a tool call or the responses of `tasks/update`, because these can hold
 * data of a run.
 */
export interface McpCall {
  /** The JSON-RPC method, for example `tools/call` or `tasks/update`. */
  mcpMethod: string;
  /** The task ID of a `tasks/*` method. Zelkova uses the run ID as the task ID. */
  runId?: RunId;
}

/** The form of a method name that the access log accepts. A different value does not go to the log. */
const METHOD_PATTERN = /^[A-Za-z0-9_./-]{1,64}$/;

/**
 * Reads the method and the task ID from the raw body of one MCP request. The SDK
 * checks the request later. A body that is not JSON, a batch and a method with an
 * unusual form give `undefined`.
 */
export function mcpCallOf(body: unknown): McpCall | undefined {
  if (!Buffer.isBuffer(body) || body.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { method, params } = parsed as { method?: unknown; params?: unknown };
  if (typeof method !== 'string' || !METHOD_PATTERN.test(method)) return undefined;
  if (!method.startsWith('tasks/') || typeof params !== 'object' || params === null) return { mcpMethod: method };
  const taskId = (params as { taskId?: unknown }).taskId;
  // Only a value with the form of a run ID goes to the log. So a client cannot put other text there.
  return typeof taskId === 'string' && hasIdPrefix(taskId, 'run') ? { mcpMethod: method, runId: taskId } : { mcpMethod: method };
}

/** The params of `tasks/get` and `tasks/cancel`. */
const TASK_PARAMS = z.object({ taskId: z.string() }).passthrough();
/** The params of `tasks/update`. */
const UPDATE_PARAMS = TASK_PARAMS.extend({ inputResponses: z.record(z.string(), z.unknown()).optional() });
/** The response to an elicitation, the only input request of Zelkova. */
const ELICIT_RESPONSE = z.object({
  action: z.enum(['accept', 'decline', 'cancel']),
  content: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

/** What one MCP request carries from the web server to the server instance of the SDK. */
interface RequestContext {
  caller: Caller;
  requestId: RequestId;
}

/**
 * Registers `/mcp`: the MCP server.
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

  /**
   * The JSON-RPC error of a `tasks/*` method, with the error body in `data`. An
   * `internal` error goes to the log with its real message, and the caller gets the
   * generic message.
   */
  const protocolError = (thrown: unknown, requestId: RequestId): ProtocolError => {
    const error = toZelkovaError(thrown);
    const body = errorBody(error, requestId);
    if (error.code === 'internal') {
      const cause = error.cause instanceof Error ? error.cause : error;
      writeLine(out, 'mcp', 'error', 'An MCP task method failed with an internal error.', { requestId, error: cause.message, stack: cause.stack });
      return new ProtocolError(ProtocolErrorCode.InternalError, body.error.message ?? 'Internal error', body);
    }
    // The messages of the run service name no data of a run, so the JSON-RPC message always holds the message.
    return new ProtocolError(ProtocolErrorCode.InvalidParams, error.message, body);
  };

  /** Runs a `tasks/*` method inside `access.scope`, and turns each error into a JSON-RPC error. */
  const taskMethod = async <T>(context: RequestContext, work: () => Promise<T>): Promise<T> => {
    try {
      return await access.scope(work);
    } catch (error) {
      throw protocolError(error, context.requestId);
    }
  };

  /**
   * `tasks/update`: answers the open wait of the run with the response under its wait ID.
   * Each other response changes nothing: a response for a wait that is not open, and a
   * decline or a cancel of the form. A wait that the caller may not answer, such as a
   * `humanOnly` approval, showed a URL elicitation. The response to it only states that
   * the person saw the link, so it never counts as an answer. A response with values
   * for that wait is refused with `permission_denied`.
   */
  const updateTask = async (context: RequestContext, taskId: string, responses: Record<string, unknown>): Promise<void> => {
    const { caller } = context;
    // `runs.get` first: a run that the caller may not see is `not_found`, the same as a run that does not exist.
    const run = await runs.get(caller, taskId as RunId);
    const wait = run.wait;
    if (wait === undefined) return;
    const parsed = ELICIT_RESPONSE.safeParse(responses[wait.id]);
    if (!parsed.success) {
      if (responses[wait.id] === undefined) return;
      throw new ZelkovaError('invalid_input', 'The response to the wait is not an elicitation result.', { waitId: wait.id });
    }
    const response = parsed.data;
    if (!wait.mayAnswer) {
      const values = response.content !== undefined && Object.keys(response.content).length > 0;
      if (values) {
        throw new ZelkovaError(
          'permission_denied',
          `This client cannot answer this wait. A person must answer it in the Zelkova console: ${consoleLinkOf(publicUrl, run.id)}`,
          // No `runId`: the error body then keeps the message, and the caller sees the run already.
          { waitId: wait.id },
        );
      }
      return;
    }
    if (response.action !== 'accept') return;
    await runs.answer(caller, run.id, { waitId: wait.id, value: answerOf(wait.answerSchema, response.content) });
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

  /**
   * `tools/call`: submits the run, waits a short time for its end, and returns the result or a
   * task. The check of the client capabilities runs before it.
   */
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
    // The SDK has no Tasks runtime for a server, so Zelkova serves the three methods of the extension.
    // The SDK adds `resultType: "complete"` to each result.
    server.setRequestHandler('tasks/get', { params: TASK_PARAMS }, async (params) =>
      taskMethod(context, async () => {
        const run = await runs.get(context.caller, params.taskId as RunId);
        // The SDK types a custom result as a record, so the spread.
        return { ...detailedTaskOf(run, publicUrl, context.requestId) };
      }),
    );
    server.setRequestHandler('tasks/update', { params: UPDATE_PARAMS }, async (params, ctx) =>
      taskMethod(context, async () => {
        // The SDK can lift `inputResponses` off the params, as it does for a retried request.
        const lifted = (ctx.mcpReq as { inputResponses?: Record<string, unknown> }).inputResponses;
        await updateTask(context, params.taskId, params.inputResponses ?? lifted ?? {});
        return {};
      }),
    );
    server.setRequestHandler('tasks/cancel', { params: TASK_PARAMS }, async (params) =>
      taskMethod(context, async () => {
        // The cancel is only acknowledged. The client sees the outcome with `tasks/get`.
        await runs.cancel(context.caller, params.taskId as RunId);
        return {};
      }),
    );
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

  /** The 401 of the MCP server: its header starts the OAuth flow of the client. */
  const challenge = (request: FastifyRequest, reply: FastifyReply, message: string): FastifyReply =>
    reply
      .code(401)
      .header('www-authenticate', `Bearer resource_metadata="${resourceMetadata}"`)
      .type('application/json; charset=utf-8')
      .send(errorBody(new ZelkovaError('unauthenticated', message), options.requestIdOf(request)));

  scope.all(MCP_PATH, async (request, reply) => {
    const call = mcpCallOf(request.body);
    if (call !== undefined) options.setMcpCall(request, call);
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

