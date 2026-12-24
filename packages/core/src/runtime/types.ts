import type { AccountId, Caller, InstanceView, InternalRequest, RunId, RunStats, RunStatus, RunView, SectionView, StartableWorkflow, StepStatus, StepView, WaitId } from '../contracts/index.js';
import type { AnswerRule } from '../access/index.js';
import type { Database, StoreContribution, Transaction } from '../store/index.js';

// The core contracts own the response types of the `/v1` API. The runtime exports them again.
export type { InstanceView, RunStats, RunStatus, RunView, SectionView, StartableWorkflow, StepStatus, StepView };

// The types in this file are the public interface of the runtime.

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
   * Moves the run to `cancelled` with the reason, cancels its open wait, and stops its
   * engine workflow. The default reason is `user` for the starter and `admin` for an
   * administrator. A finished run comes back unchanged.
   * @throws {ZelkovaError} `not_found` if the caller may not see the run.
   * @throws {ZelkovaError} `permission_denied` if the caller sees the run, but is not the
   *   starter or an administrator in a session with `zelkova:runs-all`.
   * @throws {ZelkovaError} `invalid_input` if the reason is empty or longer than 500 characters.
   */
  cancel(caller: Caller, id: RunId, reason?: string): Promise<RunView>;
  /**
   * Each step of the run: its name, status, attempts, times and saved result. The core
   * contracts define `StepView`. Only the starter and an administrator in a session see the steps.
   * @throws {ZelkovaError} `not_found` for each other caller, also for a caller who may answer the wait.
   */
  steps(caller: Caller, id: RunId): Promise<StepView[]>;
  /**
   * Each section of the run, in order. Each caller who sees the run in `get` sees the
   * names and the status. Only the starter and an administrator in a session see the waits.
   * @throws {ZelkovaError} `not_found` if the caller may not see the run.
   */
  sections(caller: Caller, id: RunId): Promise<SectionView[]>;
  /**
   * Without `known`, resolves when the run is waiting or finished, or after `ms`; for MCP
   * quick runs. With `known`, the status that the client knows, resolves when the status
   * differs from it, when the run is finished, or after `ms`; for `GET /v1/runs/{id}?status=`.
   */
  settle(caller: Caller, id: RunId, ms: number, known?: RunStatus): Promise<RunView>;
  /**
   * For the console's System page: the run counts by status, the age of the oldest
   * queued run and each row of the `instances` table.
   * @throws {ZelkovaError} `permission_denied` without `zelkova:runs-all` in a session.
   */
  stats(caller: Caller): Promise<RunStats>;
  /** Called after every committed status change, on every instance; for chat relays and MCP. */
  onChange(listener: (id: RunId, status: RunStatus) => void): void;
}

export interface RuntimeModule { router: Router; runs: Runs; store: StoreContribution;
  relogins: Relogins }                // milestone 7

/**
 * The answer rule of a re-login wait. null: the name is not a browser connection. 'retry':
 * a newer session exists, so no wait opens. The source locks the connection row in tx, so
 * a save cannot pass between this call and the insert of the wait.
 */
export type ReloginRuleSource = (connection: string, sessionVersion: number | null, tx: Transaction<Database>) =>
  Promise<AnswerRule | 'retry' | null>;

/** Milestone 7: the browser module uses it for the re-login wait. */
export interface Relogins {
  /** The browser module sets it at startup. Until then, no re-login wait opens. */
  setRuleSource(source: ReloginRuleSource): void;
  /** Marks each open re-login wait of the connection answered by the account, in the transaction tx. */
  answer(connection: string, by: AccountId, tx: Transaction<Database>): Promise<number>;
  /**
   * Wakes each waiting run whose re-login wait of the connection has an answer. The browser
   * module calls it after the commit of `answer`, because the transaction of `answer` gives
   * the runtime no signal at its commit.
   */
  wake(connection: string): Promise<void>;
}
