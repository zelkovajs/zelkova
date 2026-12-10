import { AsyncLocalStorage } from 'node:async_hooks';

import type { DbosApi, DbosConfigUsed, DbosRunInput } from '../../../src/runtime/index.js';

type DbosWorkflow = (input: DbosRunInput) => Promise<void>;

/** One DBOS workflow in the fake system database. */
export interface SavedWorkflow {
  workflowID: string;
  /** The name that `registerWorkflow` got for the workflow function. */
  name: string;
  executorID: string;
  status: 'ENQUEUED' | 'PENDING' | 'SUCCESS' | 'ERROR' | 'CANCELLED' | 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
  input: DbosRunInput;
  /** The token of the execution that owns the workflow. Each start or recovery gives a new token. */
  owner?: object;
}

/** The fake of `DBOSWorkflowConflictError`: a different execution owns the workflow now. */
export class FakeWorkflowConflictError extends Error {
  constructor(workflowID: string) {
    super(`Workflow ${workflowID} is no longer owned by this execution`);
  }
}

/**
 * The DBOS tables of the fake. The tables stay when a process stops. So a test that
 * starts a second process gives each `FakeDbos` the same `FakeSystemDatabase`.
 */
export class FakeSystemDatabase {
  workflows = new Map<string, SavedWorkflow>();
  /** Each step output, by `<workflow ID>/<step name>`. */
  outputs = new Map<string, unknown>();
  /** The start and the end of each saved step, by `<workflow ID>/<step name>`, in epoch milliseconds. */
  times = new Map<string, { startedAtEpochMs: number; completedAtEpochMs: number }>();
}

/**
 * A fake of the static DBOS class in one process. DBOS does not run on PGlite
 * (decision 0001), so this fake shows only that the executor calls DBOS as SPECS.md
 * states. It records each call, and it runs each started workflow at once.
 *
 * The fake keeps its workflows and step outputs in a `FakeSystemDatabase`. As DBOS
 * 5.7 does, `launch` recovers each `PENDING` workflow of its own executor ID. A
 * recovered workflow gets each saved step output back.
 *
 * As DBOS 5.7 does, each start or recovery of a workflow gives the new execution the
 * ownership. A step or a `recv` of an older execution saves nothing, and it throws
 * `FakeWorkflowConflictError`. That execution then stops, and the owner ends the workflow.
 */
export class FakeDbos implements DbosApi {
  config: DbosConfigUsed | undefined;
  launched = false;
  shutdowns = 0;
  workflows = new Map<string, DbosWorkflow>();
  queues: Array<{ name: string; options: { workerConcurrency: number; globalConcurrency?: number } }> = [];
  started: Array<{ workflowID: string; queueName: string; input: DbosRunInput }> = [];
  /** Each step that ran and saved its output. A step that returns a saved output does not appear again. */
  steps: Array<{ workflowID: string; name: string; retriesAllowed: boolean; output: unknown }> = [];
  sleeps: number[] = [];
  /** Each call of `recv`: the workflow, the topic and the timeout in seconds. */
  recvs: Array<{ workflowID: string; topic: string; timeoutSeconds: number }> = [];
  /** Each call of `send`. */
  sends: Array<{ workflowID: string; message: unknown; topic: string }> = [];
  /** The ID of each call of `cancelWorkflow`. */
  cancels: string[] = [];
  /** The messages that no `recv` took yet, by `<workflow ID>/<topic>`. */
  private readonly messages = new Map<string, number>();
  private readonly waiters = new Map<string, () => void>();
  migrated: string[] = [];
  deleted: string[][] = [];
  /** The ID of each workflow that `launch` or `recoverWorkflows` recovered. */
  recovered: string[] = [];
  /** The executor IDs of each call of `recoverWorkflows`. */
  recoverCalls: string[][] = [];
  /** The options of each call of `shutdown`. */
  shutdownOptions: Array<{ workflowCompletionTimeoutMS?: number } | undefined> = [];
  runs: Promise<void>[] = [];
  /** The ID of each workflow whose execution in this process DBOS fenced out. */
  fenced: string[] = [];
  /** The workflow that the current async context runs, and the token of its execution. Each run has its own value. */
  private readonly current = new AsyncLocalStorage<{ workflowID: string; owner: object }>();

  constructor(readonly system: FakeSystemDatabase = new FakeSystemDatabase()) {}

  setConfig(config: DbosConfigUsed): void {
    this.config = config;
  }
  async launch(): Promise<void> {
    this.launched = true;
    for (const saved of this.system.workflows.values()) {
      if (saved.status !== 'PENDING' || saved.executorID !== this.config!.executorID) continue;
      this.recovered.push(saved.workflowID);
      this.execute(saved);
    }
  }
  async shutdown(options?: { workflowCompletionTimeoutMS?: number }): Promise<void> {
    this.shutdowns += 1;
    this.shutdownOptions.push(options);
  }
  /** The number of calls of `deactivateEventReceivers`. The fake has no queue, so the call changes nothing else. */
  deactivations = 0;
  async deactivateEventReceivers(): Promise<void> {
    this.deactivations += 1;
  }
  /**
   * As DBOS 5.7 does, puts each `PENDING` workflow of each executor ID back in its
   * queue. This fake then runs it at once in this process, under its own executor ID.
   */
  async recoverWorkflows(executorIDs: string[]): Promise<unknown[]> {
    this.recoverCalls.push([...executorIDs]);
    const handles: unknown[] = [];
    for (const saved of this.system.workflows.values()) {
      if (saved.status !== 'PENDING' || !executorIDs.includes(saved.executorID)) continue;
      saved.executorID = this.config!.executorID;
      this.recovered.push(saved.workflowID);
      handles.push({ workflowID: saved.workflowID });
      this.execute(saved);
    }
    return handles;
  }
  async listWorkflows(input: { workflowIDs: string[] }): Promise<Array<{ workflowID: string; status: string }>> {
    return input.workflowIDs.flatMap((id) => {
      const saved = this.system.workflows.get(id);
      return saved === undefined ? [] : [{ workflowID: id, status: saved.status }];
    });
  }
  /** As DBOS 5.7 does, lists the saved steps of the workflow in the order that they ran. */
  async listWorkflowSteps(workflowID: string) {
    if (!this.system.workflows.has(workflowID)) return undefined;
    const prefix = `${workflowID}/`;
    return [...this.system.outputs]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, output]) => ({ name: key.slice(prefix.length), output, ...this.system.times.get(key) }));
  }
  registerWorkflow(fn: DbosWorkflow, config: { name: string }): DbosWorkflow {
    if (this.launched) throw new Error('DBOS registers a workflow only before the launch.');
    this.workflows.set(config.name, fn);
    return fn;
  }
  async registerQueue(name: string, options: { workerConcurrency: number; globalConcurrency?: number }): Promise<unknown> {
    if (!this.launched) throw new Error('The executor registers each queue after the launch.');
    // The real DBOS refuses this queue with the same message.
    if (options.globalConcurrency !== undefined && options.workerConcurrency > options.globalConcurrency) {
      throw new Error('concurrency must be greater than or equal to workerConcurrency');
    }
    this.queues.push({ name, options });
    return undefined;
  }
  startWorkflow(fn: DbosWorkflow, params: { workflowID: string; queueName: string }) {
    const name = [...this.workflows].find(([, registered]) => registered === fn)?.[0];
    if (name === undefined) throw new Error('DBOS starts only a registered workflow.');
    return async (input: DbosRunInput): Promise<unknown> => {
      if (this.system.workflows.has(params.workflowID)) return undefined;
      this.started.push({ ...params, input });
      const saved: SavedWorkflow = {
        workflowID: params.workflowID,
        name,
        executorID: this.config!.executorID,
        status: 'PENDING',
        input,
      };
      this.system.workflows.set(saved.workflowID, saved);
      this.execute(saved);
      return undefined;
    };
  }
  /** The ID of each call of `cancelWorkflow` that a workflow made for itself. */
  selfCancels: string[] = [];
  /** Each call of `cancelWorkflow` from outside a workflow waits for this promise. Without it, the call does not wait. */
  cancelGate: Promise<void> | undefined;
  /**
   * As DBOS 5.7 does, sets the workflow `CANCELLED` unless it ended, and wakes its `recv`.
   * As decision 0002 states, a workflow that cancels itself loses its ownership, and the
   * call throws `DBOSWorkflowConflictError`.
   */
  async cancelWorkflow(workflowID: string): Promise<void> {
    const self = this.current.getStore()?.workflowID === workflowID;
    if (self) this.selfCancels.push(workflowID);
    else {
      this.cancels.push(workflowID);
      await this.cancelGate;
    }
    const saved = this.system.workflows.get(workflowID);
    if (saved === undefined || saved.status === 'SUCCESS' || saved.status === 'ERROR') return;
    saved.status = 'CANCELLED';
    for (const [key, waiter] of [...this.waiters]) {
      if (!key.startsWith(`${workflowID}/`)) continue;
      this.waiters.delete(key);
      waiter();
    }
    if (self) {
      delete saved.owner;
      throw new FakeWorkflowConflictError(workflowID);
    }
  }
  /** As DBOS 5.7 does, a call in a cancelled workflow throws. */
  private checkCancelled(workflowID: string): void {
    if (this.system.workflows.get(workflowID)?.status === 'CANCELLED') throw new Error(`Workflow ${workflowID} has been cancelled`);
  }
  /** As DBOS 5.7 does when it records a call, throws if a different execution owns the workflow now. */
  private checkOwner(workflowID: string, owner: object): void {
    if (this.system.workflows.get(workflowID)?.owner !== owner) throw new FakeWorkflowConflictError(workflowID);
  }
  isConflict(error: unknown): boolean {
    return error instanceof FakeWorkflowConflictError;
  }
  async runStep<T>(fn: () => Promise<T>, config: { name: string; retriesAllowed: false }): Promise<T> {
    const context = this.current.getStore();
    if (context === undefined) throw new Error('DBOS runs a step only inside a workflow.');
    const { workflowID } = context;
    this.checkCancelled(workflowID);
    const key = `${workflowID}/${config.name}`;
    if (this.system.outputs.has(key)) return this.system.outputs.get(key) as T;
    const startedAtEpochMs = Date.now();
    const output = await fn();
    this.checkOwner(workflowID, context.owner);
    this.system.outputs.set(key, output);
    this.system.times.set(key, { startedAtEpochMs, completedAtEpochMs: Date.now() });
    this.steps.push({ workflowID, name: config.name, retriesAllowed: config.retriesAllowed, output });
    return output;
  }
  /** A sleep ends when this promise resolves. Without it, a sleep ends at once. */
  sleepGate: Promise<void> | undefined;
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    await this.sleepGate;
  }
  /** Returns at once if a message waits. Else it waits for `send`. The fake has no timeout and does not save the call. */
  async recv(topic: string, timeoutSeconds: number): Promise<unknown> {
    const context = this.current.getStore();
    if (context === undefined) throw new Error('DBOS receives only inside a workflow.');
    const { workflowID } = context;
    this.recvs.push({ workflowID, topic, timeoutSeconds });
    const key = `${workflowID}/${topic}`;
    this.checkCancelled(workflowID);
    if (!this.messages.has(key)) await new Promise<void>((resolve) => this.waiters.set(key, resolve));
    this.checkCancelled(workflowID);
    this.checkOwner(workflowID, context.owner);
    const count = this.messages.get(key) ?? 1;
    if (count <= 1) this.messages.delete(key);
    else this.messages.set(key, count - 1);
    return null;
  }
  async send(workflowID: string, message: null, topic: string): Promise<void> {
    if (!this.system.workflows.has(workflowID)) throw new Error(`Sent to non-existent destination workflow UUID: ${workflowID}`);
    this.sends.push({ workflowID, message, topic });
    const key = `${workflowID}/${topic}`;
    this.messages.set(key, (this.messages.get(key) ?? 0) + 1);
    const waiter = this.waiters.get(key);
    this.waiters.delete(key);
    waiter?.();
  }
  async migrate(url: string): Promise<void> {
    this.migrated.push(url);
  }
  /** Each call of `cancelWorkflowsAt`: the URL and the IDs. */
  clientCancels: Array<{ url: string; ids: string[] }> = [];
  async cancelWorkflowsAt(url: string, ids: string[]): Promise<void> {
    this.clientCancels.push({ url, ids: [...ids] });
    for (const id of ids) await this.cancelWorkflow(id);
  }
  async deleteWorkflows(ids: string[]): Promise<void> {
    this.deleted.push([...ids]);
    for (const id of ids) this.system.workflows.delete(id);
    for (const key of [...this.system.outputs.keys()]) {
      if (ids.some((id) => key.startsWith(`${id}/`))) this.system.outputs.delete(key);
    }
    this.started = this.started.filter((s) => !ids.includes(s.workflowID));
    this.steps = this.steps.filter((s) => !ids.includes(s.workflowID));
  }

  /** Runs a saved workflow after the current call returns, as a DBOS queue does. */
  private execute(saved: SavedWorkflow): void {
    const fn = this.workflows.get(saved.name)!;
    const owner = {};
    saved.owner = owner;
    this.runs.push(
      this.current.run({ workflowID: saved.workflowID, owner }, async () => {
        await Promise.resolve();
        try {
          await fn(saved.input);
          if (saved.owner !== owner) throw new FakeWorkflowConflictError(saved.workflowID);
          if (saved.status !== 'CANCELLED') saved.status = 'SUCCESS';
        } catch (error) {
          // DBOS waits for the outcome that the owner records, and changes nothing.
          if (error instanceof FakeWorkflowConflictError) {
            if (!this.selfCancels.includes(saved.workflowID)) this.fenced.push(saved.workflowID);
            return;
          }
          if (saved.status !== 'CANCELLED') saved.status = 'ERROR';
        }
      }),
    );
  }
}
