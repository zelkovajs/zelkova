import { ZelkovaError, standardOutput, timerMs, writeLine } from '../contracts/index.js';
import type { OutputLine, RunId } from '../contracts/index.js';

import { createRunExecution, queueName } from './execution.js';
import type { Durable, RunExecutionOptions } from './execution.js';
import type { Executor, ExecutorFactory, ExecutorHost } from './executor.js';
import { createInstanceLimiter } from './limiter.js';

/**
 * Decision 0001 states that DBOS 5.7 does not run on PGlite. So the tests, and later
 * the testing module, run the shared wrapper on this small engine. It keeps in memory
 * what DBOS keeps in its tables: the input of each engine workflow, the saved value
 * of each step, and the queues with their limits.
 */
export interface MemoryExecutorOptions {
  instantiate?: RunExecutionOptions['instantiate'];
  tools?: RunExecutionOptions['tools'];
  /** A number in [0, 1) for the jitter of a retry backoff. The default is `Math.random`. */
  random?: () => number;
  out?: OutputLine;
  /**
   * The real time in milliseconds that `close` waits for the abandoned executions. The
   * engine abandons a run only at a step, so a run that waits outside a step never ends.
   * After this time, `close` reports each such run and returns. The default is 2000.
   */
  closeTimeoutMs?: number;
}

/** The error of an engine call in a cancelled workflow. DBOS throws `DBOSWorkflowCancelledError` in this place. */
function cancelledError(runId: RunId): ZelkovaError {
  return new ZelkovaError('cancelled', 'The engine cancelled this workflow.', { runId });
}

/** The default of `closeTimeoutMs`. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 2000;

/** The longest timer of one `recv`: the largest delay of a timer of Node.js. A longer wait calls `recv` again. */
export const MAX_RECV_MS = 2_147_483_647;

/** What the engine saved for one engine workflow, in the form that DBOS saves it: JSON. */
export interface SavedWorkflow {
  name: string;
  queue: string;
  input: unknown;
  status: 'ENQUEUED' | 'PENDING' | 'SUCCESS' | 'ERROR' | 'CANCELLED';
  steps: Array<{ name: string; output: unknown }>;
}

export interface MemoryExecutor {
  /** Give this to `createRuntime` as `executor`. */
  factory: ExecutorFactory;
  /**
   * Resolves when each run that executes waits for a message, and no queue holds a run
   * that it can start. A run at a wait executes, but it does nothing until an answer.
   */
  idle(): Promise<void>;
  /**
   * Acts as a crash of the instance during the run: abandons the current execution,
   * which saves no more steps, and executes the run again from its saved steps.
   */
  restart(runId: RunId): Promise<void>;
  /** What the engine saved for the run, or `undefined` if it never got the run. */
  saved(runId: RunId): SavedWorkflow | undefined;
  /** Each saved engine workflow, for a test that reads all of the engine's data. */
  all(): SavedWorkflow[];
  /** The ID of each run that the engine executes now. A run in a durable sleep or at a wait executes. */
  executing(): RunId[];
  /** The ID of each run that waits for a message in `Durable.recv`: a run at a wait. */
  receiving(): RunId[];
  /**
   * Calls the listener after each execution starts or ends. The testing module uses it
   * to find when every run waits or ends. Returns the function that removes the listener.
   */
  watch(listener: () => void): () => void;
}

interface EngineWorkflow {
  queue: string;
  input: { runId: RunId };
  status: SavedWorkflow['status'];
  steps: Map<string, string>;
  /** The start and the end of each saved step, in epoch milliseconds of the clock of the host. */
  times: Map<string, { startedAtMs: number; completedAtMs: number }>;
  /** The number of messages on each topic that no `recv` took yet. They stay across a restart, as in DBOS. */
  messages: Map<string, number>;
  /** Called at each message. */
  wake: Set<() => void>;
  /** Grows at each restart. A step of an older execution saves nothing. */
  generation: number;
  abandon: AbortController;
  /** Aborts at the cancel of the workflow. It wakes a sleep or a `recv` in progress. */
  cancel: AbortController;
  done: Promise<void>;
}

interface Queue {
  name: string;
  workerConcurrency: number;
  globalConcurrency: number | undefined;
  pending: RunId[];
  running: number;
}

export function memoryExecutor(options: MemoryExecutorOptions = {}): MemoryExecutor {
  const workflows = new Map<RunId, EngineWorkflow>();
  const queues = new Map<string, Queue>();
  const idleWaiters: Array<() => void> = [];
  const executing = new Set<RunId>();
  const receiving = new Set<RunId>();
  const watchers = new Set<() => void>();
  const changed = (): void => {
    for (const watcher of [...watchers]) watcher();
  };
  let host: ExecutorHost | undefined;
  let execution: ReturnType<typeof createRunExecution> | undefined;
  let closed = false;
  let active = 0;

  const checkIdle = (): void => {
    if (active > receiving.size) return;
    for (const waiter of idleWaiters.splice(0)) waiter();
  };

  /** Takes one message of the topic. Returns false if the topic has none. */
  const take = (wf: EngineWorkflow, topic: string): boolean => {
    const count = wf.messages.get(topic) ?? 0;
    if (count === 0) return false;
    if (count === 1) wf.messages.delete(topic);
    else wf.messages.set(topic, count - 1);
    return true;
  };

  const durableFor = (id: RunId, wf: EngineWorkflow, generation: number): Durable => {
    let sleeps = 0;
    let recvs = 0;
    const stale = (): boolean => wf.generation !== generation || closed;
    /** As DBOS does, a cancelled workflow stops at its next engine call. */
    const halt = (): void => {
      if (stale()) throw new ZelkovaError('internal', 'The engine abandoned this execution.');
      if (wf.status === 'CANCELLED') throw cancelledError(id);
    };
    return {
      abandoned: wf.abandon.signal,
      async step(name, fn) {
        halt();
        const saved = wf.steps.get(name);
        if (saved !== undefined) return JSON.parse(saved) as never;
        const startedAtMs = host!.clock.now().getTime();
        const value = await fn();
        if (stale()) throw new ZelkovaError('internal', 'The engine abandoned this execution.');
        // DBOS saves the value as JSON. A copy through JSON keeps the two engines alike.
        const text = JSON.stringify(value) ?? 'null';
        wf.steps.set(name, text);
        wf.times.set(name, { startedAtMs, completedAtMs: host!.clock.now().getTime() });
        return JSON.parse(text) as never;
      },
      async sleep(ms) {
        const name = `$sleep#${++sleeps}`;
        halt();
        const clock = host!.clock;
        let wakeAt = Number(wf.steps.get(name) ?? Number.NaN);
        if (Number.isNaN(wakeAt)) {
          wakeAt = clock.now().getTime() + ms;
          wf.steps.set(name, String(wakeAt));
        }
        const left = wakeAt - clock.now().getTime();
        if (left > 0) await clock.sleep(left, AbortSignal.any([wf.abandon.signal, wf.cancel.signal])).catch(() => {});
        halt();
      },
      async recv(topic, timeoutMs) {
        const name = `$recv#${++recvs}`;
        halt();
        if (wf.steps.has(name)) return;
        // A timer of the clock of the host, not a sleep: a test drive does not move the
        // clock past a wait. A timer of the system cannot hold more than about 24 days.
        let timedOut = false;
        const timer =
          timeoutMs === undefined
            ? undefined
            : host!.clock.setTimeout(() => {
                timedOut = true;
                for (const wake of [...wf.wake]) wake();
              }, Math.min(timeoutMs, MAX_RECV_MS));
        // DBOS takes the message and saves the step in one transaction. This engine does both at once.
        try {
          while (!take(wf, topic) && !timedOut) {
            receiving.add(id);
            changed();
            checkIdle();
            try {
              await new Promise<void>((resolve) => {
                // An abandon or a cancel also ends the wait. The check below throws the error.
                const signal = AbortSignal.any([wf.abandon.signal, wf.cancel.signal]);
                const onAbort = (): void => {
                  wf.wake.delete(onWake);
                  resolve();
                };
                const onWake = (): void => {
                  wf.wake.delete(onWake);
                  signal.removeEventListener('abort', onAbort);
                  resolve();
                };
                if (signal.aborted) {
                  onAbort();
                  return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
                wf.wake.add(onWake);
              });
            } finally {
              receiving.delete(id);
              changed();
            }
            halt();
          }
        } finally {
          timer?.cancel();
        }
        wf.steps.set(name, 'null');
      },
    };
  };

  const start = (id: RunId, wf: EngineWorkflow, queue: Queue): void => {
    const generation = wf.generation;
    wf.status = 'PENDING';
    queue.running += 1;
    active += 1;
    executing.add(id);
    changed();
    wf.done = execution!
      .execute(id, durableFor(id, wf, generation))
      .then(
        () => {
          if (wf.generation === generation && wf.status !== 'CANCELLED') wf.status = 'SUCCESS';
        },
        (error: unknown) => {
          if (wf.generation !== generation || wf.status === 'CANCELLED') return;
          wf.status = 'ERROR';
          writeLine(options.out ?? standardOutput, 'runtime', 'error', 'A run ended with an error of the engine.', {
            runId: id,
            error: error instanceof ZelkovaError ? error.code : 'internal',
          });
        },
      )
      .finally(() => {
        queue.running -= 1;
        active -= 1;
        executing.delete(id);
        dispatch();
        checkIdle();
        changed();
      });
  };

  const dispatch = (): void => {
    if (closed) return;
    for (const queue of queues.values()) {
      while (
        queue.pending.length > 0 &&
        queue.running < queue.workerConcurrency &&
        (queue.globalConcurrency === undefined || queue.running < queue.globalConcurrency)
      ) {
        const id = queue.pending.shift()!;
        const wf = workflows.get(id);
        if (wf !== undefined && wf.status === 'ENQUEUED') start(id, wf, queue);
      }
    }
  };

  const view = (wf: EngineWorkflow): SavedWorkflow => ({
    name: wf.queue,
    queue: wf.queue,
    input: structuredClone(wf.input),
    status: wf.status,
    steps: [...wf.steps].map(([name, output]) => ({ name, output: JSON.parse(output) as unknown })),
  });

  const factory: ExecutorFactory = (given) => {
    host = given;
    const out = options.out ?? standardOutput;
    const limiter = createInstanceLimiter(given.settings.maxRunning);
    execution = createRunExecution({
      host: given,
      limiter,
      out,
      ...(options.instantiate !== undefined ? { instantiate: options.instantiate } : {}),
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      ...(options.random !== undefined ? { random: options.random } : {}),
    });
    for (const workflow of given.workflows.all()) {
      const name = queueName(workflow);
      queues.set(name, {
        name,
        workerConcurrency: given.settings.maxRunning,
        globalConcurrency: workflow.concurrency,
        pending: [],
        running: 0,
      });
    }
    const executor: Executor = {
      async enqueue(run) {
        if (closed) throw new ZelkovaError('source_unavailable', 'The engine is closed.');
        // The run ID is the workflow ID, so a second enqueue has no effect.
        if (workflows.has(run.runId)) return;
        const queue = queues.get(queueName({ name: run.workflow, version: run.version }));
        if (queue === undefined) {
          throw new ZelkovaError('internal', 'The engine has no queue for the workflow version.', { workflow: run.workflow });
        }
        workflows.set(run.runId, {
          queue: queue.name,
          input: { runId: run.runId },
          status: 'ENQUEUED',
          steps: new Map(),
          times: new Map(),
          messages: new Map(),
          wake: new Set(),
          generation: 0,
          abandon: new AbortController(),
          cancel: new AbortController(),
          done: Promise.resolve(),
        });
        queue.pending.push(run.runId);
        // DBOS dequeues in the background, so the run starts after `enqueue` returns.
        queueMicrotask(dispatch);
      },
      async close() {
        closed = true;
        for (const wf of workflows.values()) wf.abandon.abort();
        const ended = new Set<RunId>();
        const waits = [...workflows].map(([id, wf]) => wf.done.finally(() => ended.add(id)));
        // A real timer, not the clock of the host: a test clock does not move during close.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timerMs(options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS));
          timer.unref?.();
        });
        const result = await Promise.race([Promise.allSettled(waits), limit]);
        clearTimeout(timer);
        if (result !== 'timeout') return;
        const left = [...executing].filter((id) => !ended.has(id));
        writeLine(out, 'runtime', 'warn', 'The engine closed without the end of some runs. Each one waits outside a step.', {
          runIds: left,
        });
      },
      running: () => limiter.running(),
      // This engine knows only the runs of its own process. So it suits one instance on a database.
      known: async (runIds) => runIds.filter((id) => workflows.has(id)),
      async cancel(runId) {
        const wf = workflows.get(runId);
        if (wf === undefined || wf.status === 'SUCCESS' || wf.status === 'ERROR' || wf.status === 'CANCELLED') return;
        wf.status = 'CANCELLED';
        // A queued workflow leaves its queue. A workflow that executes stops at its next engine call.
        const queue = queues.get(wf.queue);
        if (queue !== undefined) queue.pending = queue.pending.filter((pending) => pending !== runId);
        wf.cancel.abort();
        changed();
      },
      async send(runId, topic) {
        const wf = workflows.get(runId);
        // DBOS refuses a message to a workflow that does not exist.
        if (wf === undefined) throw new ZelkovaError('internal', 'The engine does not have the run.', { runId });
        wf.messages.set(topic, (wf.messages.get(topic) ?? 0) + 1);
        for (const wake of [...wf.wake]) wake();
      },
      async steps(runId) {
        const wf = workflows.get(runId);
        if (wf === undefined) return [];
        return [...wf.steps].map(([name, output]) => ({
          name,
          output: JSON.parse(output) as unknown,
          ...(wf.times.has(name) ? { startedAtMs: wf.times.get(name)!.startedAtMs, completedAtMs: wf.times.get(name)!.completedAtMs } : {}),
        }));
      },
    };
    return executor;
  };

  return {
    factory,
    idle() {
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        queueMicrotask(checkIdle);
      });
    },
    async restart(runId) {
      const wf = workflows.get(runId);
      if (wf === undefined || execution === undefined) throw new ZelkovaError('not_found', 'The engine does not have the run.');
      // DBOS does not recover a cancelled workflow.
      if (wf.status === 'CANCELLED') return;
      const queue = queues.get(wf.queue)!;
      if (wf.status === 'PENDING') {
        wf.generation += 1;
        wf.abandon.abort();
        await wf.done;
      }
      wf.abandon = new AbortController();
      wf.status = 'ENQUEUED';
      // A recovered workflow does not wait in its queue again: DBOS recovery starts it at once.
      queue.pending = queue.pending.filter((pending) => pending !== runId);
      start(runId, wf, queue);
    },
    saved(runId) {
      const wf = workflows.get(runId);
      return wf === undefined ? undefined : view(wf);
    },
    all: () => [...workflows.values()].map(view),
    executing: () => [...executing],
    receiving: () => [...receiving],
    watch(listener) {
      watchers.add(listener);
      return () => watchers.delete(listener);
    },
  };
}
