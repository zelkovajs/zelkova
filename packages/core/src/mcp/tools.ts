import type { RunId, RunStatus, RunView, StartableWorkflow } from '../contracts/index.js';
import type { ErrorBody } from '../server/errors.js';

/** The name of the MCP Tasks extension. A client must declare it to call a tool. */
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

/** The task status of a run status, from the table of WHITEPAPER.md, section "Runs over MCP". */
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

/**
 * The status message of a task. The model of a client often does not see the forms
 * and the links that the client shows to the person. So the message itself names
 * the run, its state and the console link.
 */
export function statusMessageOf(run: RunView, publicUrl: string): string {
  const link = consoleLinkOf(publicUrl, run.id);
  const name = `The run ${run.id} of the workflow ${run.workflow}`;
  switch (run.status) {
    case 'queued':
      return `${name} waits for a free place to start. Follow it in the console: ${link}`;
    case 'running':
      return `${name} is in progress. Follow it in the console: ${link}`;
    case 'waiting': {
      const question = run.wait !== undefined ? ` The question: ${run.wait.question}` : '';
      return `${name} waits for an answer.${question} A person can answer it in the console: ${link}`;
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
 * The base fields of the task of a run. `tools/call` returns them, and #343 adds the
 * fields of `tasks/get` (the result, the error and the input requests) to them.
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

/** True for a plain JSON object, which MCP accepts as `structuredContent`. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The tool result of a run that succeeded: the result as JSON text and, for a JSON
 * object, as structured content too.
 */
export function successResultOf(run: RunView): ToolResult {
  const text = run.result === undefined ? `The run ${run.id} succeeded with no result.` : JSON.stringify(run.result);
  return {
    content: [{ type: 'text', text }],
    ...(isJsonObject(run.result) ? { structuredContent: run.result } : {}),
    isError: false,
  };
}

/** A tool error with the error body of the core contracts, as text and as structured content. */
export function errorResultOf(body: ErrorBody): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }],
    structuredContent: body as unknown as Record<string, unknown>,
    isError: true,
  };
}
