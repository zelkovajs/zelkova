import type { RequestId, RunId, RunStatus, RunView, StartableWorkflow } from '../contracts/index.js';
import type { ErrorBody } from '../server/errors.js';

/** The name of the MCP Tasks extension. Only a client that declares it gets a task. */
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
/** The only MCP protocol version that Zelkova serves. */
export const MCP_PROTOCOL_VERSION = '2026-07-28';
/** The time between two `tasks/get` calls that Zelkova asks a client for. */
export const TASK_POLL_INTERVAL_MS = 2_000;

/** The task states of the Tasks extension. */
export type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/** An MCP tool, as `tools/list` returns it. */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A content block of a tool result. Zelkova sends text only. */
export interface TextContent {
  type: 'text';
  text: string;
}

/** A `CallToolResult` of MCP 2026-07-28, without `resultType`: the SDK adds it. */
export interface ToolResult {
  content: TextContent[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

/** The base fields of a task. `tools/call` returns them with `resultType: "task"`. */
export interface TaskBase {
  taskId: string;
  status: TaskStatus;
  statusMessage: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** `null`: the task stays as long as its run. The retention of the workflow decides that time. */
  ttlMs: null;
  pollIntervalMs: number;
}

/** The property that holds a workflow input that is not a JSON object. */
export const WRAPPED_INPUT = 'input';

/** True if the JSON Schema describes a JSON object, so the tool arguments are the input itself. */
function isObjectSchema(schema: object): boolean {
  return (schema as { type?: unknown }).type === 'object';
}

/**
 * The tool of a workflow. An MCP tool takes a JSON object as its arguments. So a
 * workflow with an object input uses its input schema as it is. Each other workflow
 * gets a tool with one property, `input`, that holds the input.
 */
export function toolOf(workflow: StartableWorkflow): McpTool {
  const schema = workflow.inputSchema;
  const inputSchema: Record<string, unknown> = isObjectSchema(schema)
    ? { ...(schema as Record<string, unknown>) }
    : { type: 'object', properties: { [WRAPPED_INPUT]: schema }, required: [WRAPPED_INPUT], additionalProperties: false };
  return { name: workflow.name, description: workflow.description, inputSchema };
}

/** The workflow input from the arguments of `tools/call`. `toolOf` states the rule. */
export function inputOf(workflow: StartableWorkflow | undefined, args: Record<string, unknown> | undefined): unknown {
  const value = args ?? {};
  if (workflow === undefined || isObjectSchema(workflow.inputSchema)) return value;
  return value[WRAPPED_INPUT];
}

/** The task status of a run status, from the state mapping of the MCP tasks. */
export function taskStatusOf(status: RunStatus): TaskStatus {
  switch (status) {
    case 'queued':
    case 'running':
      return 'working';
    case 'waiting':
      return 'input_required';
    case 'succeeded':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

/** The address of a run in the console. */
export function consoleLinkOf(publicUrl: string, id: RunId): string {
  return `${publicUrl}/runs/${encodeURIComponent(id)}`;
}

/** The name of a run in a sentence: `The run <id> of the workflow <name>`. */
function nameOf(run: RunView): string {
  return `The run ${run.id} of the workflow ${run.workflow}`;
}

/** The question of the open wait. A lost question (#710) gets a text that states the loss, not an empty text. */
function questionOf(run: RunView, wait: NonNullable<RunView['wait']>): string {
  return run.lost?.includes('wait.question') === true ? 'The question is lost after the loss of its master key.' : wait.question;
}

/**
 * The status message of a task. The model of a client often does not see the forms
 * and the links that the client shows to the person. So the message itself names
 * the run, its state, the question of a wait, who can answer it and the console link.
 */
export function statusMessageOf(run: RunView, publicUrl: string): string {
  const link = consoleLinkOf(publicUrl, run.id);
  const name = nameOf(run);
  switch (run.status) {
    case 'queued':
      return `${name} waits for a free place to start. Follow it in the console: ${link}`;
    case 'running':
      return `${name} is in progress. Follow it in the console: ${link}`;
    case 'waiting': {
      const wait = run.wait;
      if (wait === undefined) return `${name} waits for an answer. Follow it in the console: ${link}`;
      const question = questionOf(run, wait);
      if (wait.mayAnswer) {
        return `${name} waits for an answer. The question: ${question} The client shows the question to the person as a form, and the run continues after the answer. The console also takes the answer: ${link}`;
      }
      return `${name} waits for an answer that this client cannot give. The question: ${question} A person must answer it in the Zelkova console: ${link} The run continues after that answer.`;
    }
    case 'succeeded':
      return `${name} succeeded.`;
    case 'failed':
      return `${name} failed${run.error !== undefined ? ` with the error ${run.error.code}` : ''}. See the console: ${link}`;
    case 'cancelled':
      return `${name} was cancelled${run.cancelReason !== undefined ? ` (${run.cancelReason})` : ''}.`;
  }
}

/**
 * The base fields of the task of a run. `tools/call` returns them, and `tasks/get`
 * adds the fields of `detailedTaskOf` to them.
 */
export function taskOf(run: RunView, publicUrl: string): TaskBase {
  return {
    taskId: run.id,
    status: taskStatusOf(run.status),
    statusMessage: statusMessageOf(run, publicUrl),
    createdAt: run.createdAt,
    lastUpdatedAt: run.finishedAt ?? run.startedAt ?? run.createdAt,
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

/** The property of the form that holds an answer that is not a JSON object. */
export const WRAPPED_ANSWER = 'answer';

/**
 * The schema of the form for a wait. An elicitation form describes a JSON object. So
 * an answer schema of `type: "object"` is the form as it is. Each other answer schema
 * gets a form with one property, `answer`, that holds the answer.
 */
export function formSchemaOf(answerSchema: object): Record<string, unknown> {
  return isObjectSchema(answerSchema)
    ? { ...(answerSchema as Record<string, unknown>) }
    : { type: 'object', properties: { [WRAPPED_ANSWER]: answerSchema }, required: [WRAPPED_ANSWER] };
}

/** The answer of a wait from the content of a form. `formSchemaOf` states the rule. */
export function answerOf(answerSchema: object, content: Record<string, unknown> | undefined): unknown {
  const value = content ?? {};
  return isObjectSchema(answerSchema) ? value : value[WRAPPED_ANSWER];
}

/** An input request of a task: an elicitation, with a form or with a URL. */
export interface InputRequest {
  method: 'elicitation/create';
  params:
    | { mode: 'form'; message: string; requestedSchema: Record<string, unknown> }
    | { mode: 'url'; message: string; url: string; elicitationId: string };
}

/**
 * The input requests of a waiting run, under the key of the wait ID. A wait that the
 * caller may answer gives a form. Each other wait, such as a `humanOnly` approval,
 * gives the console link and no form.
 */
export function inputRequestsOf(run: RunView, publicUrl: string): Record<string, InputRequest> {
  const wait = run.wait;
  if (wait === undefined) return {};
  const question = questionOf(run, wait);
  if (wait.mayAnswer) {
    return {
      [wait.id]: { method: 'elicitation/create', params: { mode: 'form', message: question, requestedSchema: formSchemaOf(wait.answerSchema) } },
    };
  }
  return {
    [wait.id]: {
      method: 'elicitation/create',
      params: {
        mode: 'url',
        message: `A person must answer this question in the Zelkova console: ${question}`,
        url: consoleLinkOf(publicUrl, run.id),
        elicitationId: wait.id,
      },
    },
  };
}

/**
 * The JSON-RPC error code of a failed task. The JSON-RPC range from -32000 to -32099
 * is for errors of the server, and MCP itself does not use -32000.
 */
export const RUN_FAILED_CODE = -32000;

/** The `error` of a failed task: a JSON-RPC error, with the error body in `data`. */
export interface TaskError {
  code: number;
  message: string;
  data?: ErrorBody;
}

/** A task as `tasks/get` returns it: the base fields and the fields of its state. */
export interface DetailedTask extends TaskBase {
  inputRequests?: Record<string, InputRequest>;
  result?: ToolResult & { resultType: 'complete' };
  error?: TaskError;
}

/**
 * The task of a run for `tasks/get`. A waiting task holds its input requests. A
 * completed task holds the tool result, and a failed task holds the error.
 */
export function detailedTaskOf(run: RunView, publicUrl: string, requestId: RequestId): DetailedTask {
  const task: DetailedTask = taskOf(run, publicUrl);
  if (task.status === 'input_required') task.inputRequests = inputRequestsOf(run, publicUrl);
  if (task.status === 'completed') task.result = { resultType: 'complete', ...taskResultOf(run) };
  if (task.status === 'failed') task.error = taskErrorOf(run, requestId);
  return task;
}

/**
 * The tool result of a completed task. The model did not see the waits of the run.
 * So the first text block states the run and its outcome, and the second one holds
 * the result as JSON text.
 */
export function taskResultOf(run: RunView): ToolResult {
  const summary: TextContent = { type: 'text', text: `${nameOf(run)} succeeded.` };
  if (run.lost?.includes('result') === true) return lostResultOf(run);
  if (run.result === undefined) return { content: [summary], isError: false };
  return {
    content: [summary, { type: 'text', text: JSON.stringify(run.result) }],
    ...(isJsonObject(run.result) ? { structuredContent: run.result } : {}),
    isError: false,
  };
}

/**
 * The error of a failed task. The message names the run, the step and the error,
 * so that it makes sense without the console. A caller who did not start the run
 * sees no run error, the same as from `runs.get`. Its error then has no `data`.
 */
export function taskErrorOf(run: RunView, requestId: RequestId): TaskError {
  const failure = run.error;
  if (failure === undefined) return { code: RUN_FAILED_CODE, message: `${nameOf(run)} failed.` };
  const step = failure.step !== null ? ` in the step ${failure.step}` : '';
  // A lost error message (#683) gets a text that states the loss, not an empty message.
  const message = run.lost?.includes('error.message') === true ? 'The error message is lost after the loss of its master key.' : failure.message;
  const data: ErrorBody = {
    error: {
      code: failure.code,
      message,
      requestId,
      runId: run.id,
      ...(failure.step !== null ? { details: { step: failure.step } } : {}),
    },
  };
  return { code: RUN_FAILED_CODE, message: `${nameOf(run)} failed${step} with the error ${failure.code}: ${message}`, data };
}

/** The tool error of a run that succeeded, but whose result a lost data key encrypted (#683). */
function lostResultOf(run: RunView): ToolResult {
  const text = `${nameOf(run)} succeeded, but its result is lost. Its data key was lost with the master key, and zelkova keys reset marked the data key lost.`;
  return { content: [{ type: 'text', text }], isError: true };
}

/** True for a plain JSON object, which MCP accepts as `structuredContent`. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The tool result of a run that succeeded: the result as JSON text and, for a JSON
 * object, as structured content too.
 */
export function successResultOf(run: RunView): ToolResult {
  if (run.lost?.includes('result') === true) return lostResultOf(run);
  const text = run.result === undefined ? `The run ${run.id} succeeded with no result.` : JSON.stringify(run.result);
  return {
    content: [{ type: 'text', text }],
    ...(isJsonObject(run.result) ? { structuredContent: run.result } : {}),
    isError: false,
  };
}

/**
 * The tool result of a run that did not succeed or fail in the quick-run wait, for a
 * client without the Tasks extension. That client cannot follow a task. So the text
 * tells its model not to call the tool again, and it gives the console link.
 */
export function unfinishedResultOf(run: RunView, publicUrl: string): ToolResult {
  if (run.status === 'cancelled') return { content: [{ type: 'text', text: statusMessageOf(run, publicUrl) }], isError: true };
  const link = consoleLinkOf(publicUrl, run.id);
  const state =
    run.status === 'waiting'
      ? `waits for an answer.${run.wait === undefined ? '' : ` The question: ${questionOf(run, run.wait)}`} A person must answer it in the Zelkova console: ${link} The run continues after that answer.`
      : `is still in progress, and it continues. Its result will show in the Zelkova console: ${link}`;
  const text = `${nameOf(run)} ${state} Do not call this tool again for the same request, because each call starts a new run. Give the link to the person.`;
  return { content: [{ type: 'text', text }], isError: false };
}

/** A tool error with the error body of the core contracts, as text and as structured content. */
export function errorResultOf(body: ErrorBody): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }],
    structuredContent: body as unknown as Record<string, unknown>,
    isError: true,
  };
}
