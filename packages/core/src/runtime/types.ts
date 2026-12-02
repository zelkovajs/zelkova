import type { Caller, InternalRequest, RunId, RunStatus, RunView, StartableWorkflow, StepStatus, StepView, WaitId } from '../contracts/index.js';
import type { StoreContribution } from '../store/index.js';

// The core contracts own the response types of the `/v1` API. The runtime exports them again.
export type { RunStatus, RunView, StartableWorkflow, StepStatus, StepView };

// The types in this file are copied from SPECS.md, section "Router and runs", part
// "2. Public interface", file `index.ts`. `Runs` lacks two methods: `cancel` (issue
// #226) and `stats` (milestone 6).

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
  answer(caller: Caller, id: RunId, answer: { waitId: WaitId; value: unknown }): Promise<RunView>;
  /**
   * Each step of the run: its name, status, attempts, times and saved result. The core
   * contracts define `StepView`. Only the starter and an administrator in a session see the steps.
   * @throws {ZelkovaError} `not_found` for each other caller, also for a caller who may answer the wait.
   */
  steps(caller: Caller, id: RunId): Promise<StepView[]>;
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
