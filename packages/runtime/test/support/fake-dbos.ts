import type { DbosApi, DbosConfigUsed, DbosRunInput } from '../../src/index.js';

/**
 * A fake of the static DBOS class. DBOS does not run on PGlite (decision 0001), so
 * this fake shows only that the executor calls DBOS as SPECS.md states. It runs each
 * started workflow at once in this process and saves each step value by name.
 */
export class FakeDbos implements DbosApi {
  config: DbosConfigUsed | undefined;
  launched = false;
  shutdowns = 0;
  workflows = new Map<string, (input: DbosRunInput) => Promise<void>>();
  queues: Array<{ name: string; options: { workerConcurrency: number; globalConcurrency?: number } }> = [];
  started: Array<{ workflowID: string; queueName: string; input: DbosRunInput }> = [];
  steps: Array<{ workflowID: string; name: string; retriesAllowed: boolean; output: unknown }> = [];
  sleeps: number[] = [];
  migrated: string[] = [];
  deleted: string[][] = [];
  runs: Promise<void>[] = [];
  private current: string | undefined;

  setConfig(config: DbosConfigUsed): void {
    this.config = config;
  }
  async launch(): Promise<void> {
    this.launched = true;
  }
  async shutdown(): Promise<void> {
    this.shutdowns += 1;
  }
  registerWorkflow(fn: (input: DbosRunInput) => Promise<void>, config: { name: string }) {
    if (this.launched) throw new Error('DBOS registers a workflow only before the launch.');
    this.workflows.set(config.name, fn);
    return fn;
  }
  async registerQueue(name: string, options: { workerConcurrency: number; globalConcurrency?: number }) {
    if (!this.launched) throw new Error('The executor registers each queue after the launch.');
    this.queues.push({ name, options });
  }
  startWorkflow(fn: (input: DbosRunInput) => Promise<void>, params: { workflowID: string; queueName: string }) {
    return async (input: DbosRunInput) => {
      if (this.started.some((s) => s.workflowID === params.workflowID)) return;
      this.started.push({ ...params, input });
      this.runs.push(
        (async () => {
          await Promise.resolve();
          this.current = params.workflowID;
          await fn(input);
        })(),
      );
    };
  }
  async runStep<T>(fn: () => Promise<T>, config: { name: string; retriesAllowed: false }): Promise<T> {
    const output = await fn();
    this.steps.push({ workflowID: this.current!, name: config.name, retriesAllowed: config.retriesAllowed, output });
    return output;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
  }
  async migrate(url: string): Promise<void> {
    this.migrated.push(url);
  }
  async deleteWorkflows(ids: string[]): Promise<void> {
    this.deleted.push([...ids]);
    this.started = this.started.filter((s) => !ids.includes(s.workflowID));
    this.steps = this.steps.filter((s) => !ids.includes(s.workflowID));
  }
}
