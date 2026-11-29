import type { Caller, ErrorCode, InternalRequest, RunId, Timestamp, WaitId } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

import type { RunStatus } from './migrations.js';

export type { RunStatus };

// The types in this file are copied from SPECS.md, section "Router and runs", part
// "2. Public interface", file `index.ts`. Milestone 1 builds a part of `Runs`:
// `answer`, `cancel` and `steps` arrive in milestone 2, and `stats` in milestone 6.

export interface RunView {
  id: RunId; workflow: string; workflowVersion: number; status: RunStatus;
  trigger: InternalRequest['trigger'];
  createdAt: Timestamp; startedAt: Timestamp | null; finishedAt: Timestamp | null;
  result?: unknown;                                   // only for the starter and zelkova:runs-all
  error?: { code: ErrorCode; step: string | null; message: string };
  cancelReason?: string;
  wait?: { id: WaitId; name: string; question: string; answerSchema: object;
           timeoutAt: Timestamp | null; mayAnswer: boolean };
}

export interface StartableWorkflow {
  name: string;
  description: string;
  version: number;
  inputSchema: object;
}

export interface Router {
  /** created is false when an idempotency key matched an existing run. */
  submit(request: InternalRequest): Promise<{ run: RunView; created: boolean }>;
  /** Workflows this caller may start, with their input schemas; for GET /v1/workflows, MCP tools/list, and chat. */
  startable(caller: Caller): Promise<StartableWorkflow[]>;
}

export interface RunListQuery {
  workflow?: string;
  status?: RunStatus;
  waiting?: 'mine';
  all?: boolean;
  account?: string; /* an account ID; needs zelkova:runs-all */
  cursor?: string;
  limit?: number;
}

export interface Runs {
  get(caller: Caller, id: RunId): Promise<RunView>;
  list(caller: Caller, query: RunListQuery): Promise<{ items: RunView[]; next?: string }>;
  /**
   * Without `known`, resolves when the run is waiting or finished, or after `ms`; for MCP
   * quick runs. With `known`, the status that the client knows, resolves when the status
   * differs from it, when the run is finished, or after `ms`; for `GET /v1/runs/{id}?status=`.
   */
  settle(caller: Caller, id: RunId, ms: number, known?: RunStatus): Promise<RunView>;
  /** Called after every committed status change, on every instance; for chat relays and MCP. */
  onChange(listener: (id: RunId, status: RunStatus) => void): void;
}

export interface RuntimeModule { router: Router; runs: Runs; store: StoreContribution }
