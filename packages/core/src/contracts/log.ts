import type { ErrorCode } from './errors.js';
import type { AccountId, LogId, RequestId, RunId, Timestamp } from './ids.js';

export type LogKind =
  | 'request'        // an entry point received a request
  | 'run.state'      // a run changed status
  | 'step'           // a step finished, failed, or will retry
  | 'tool.call'      // a tool was called, by workflow code or a model
  | 'model.call'     // the LLM provider called a model
  | 'wait'           // a wait opened, was answered, or timed out
  | 'access.denied'  // a permission check failed
  | 'admin'          // an administrative change, such as a role assignment
  | 'conflict';      // a guarded update lost a race

export interface LogEntry {
  id: LogId;
  at: Timestamp;
  kind: LogKind;
  requestId?: RequestId;
  runId?: RunId;
  workflow?: string;              // the workflow of the run, for the workflow filter (milestone 5)
  accountId?: AccountId;          // the run's caller, or the administrator for 'admin'
  name?: string;                  // step, tool, model, or wait name
  outcome: 'ok' | 'error';
  errorCode?: ErrorCode;
  durationMs?: number;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number }; // model.call only
  meta?: Record<string, string | number | boolean>; // safe metadata, e.g. { from: 'running', to: 'waiting' }
  data?: unknown;                 // inputs and other organization data, stored encrypted as data_enc; never prompts or model responses
}

/**
 * A log entry as a reader sees it. `data` is present only when the reader may see it.
 * SPECS.md, section "Logger", part "2. Public interface".
 */
export type LogView = Omit<LogEntry, 'data'> & { data?: unknown };

/**
 * One page of the logger's query: the body of `GET /v1/admin/logs` and of
 * `GET /v1/runs/{id}/logs`. `next` is absent on the last page.
 */
export interface LogPage {
  items: LogView[];
  next?: string;
}
