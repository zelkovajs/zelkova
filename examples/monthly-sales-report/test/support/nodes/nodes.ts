import { Workflow, ZelkovaError } from '@zelkovajs/core';
import type { WorkflowContext, WorkflowOptions } from '@zelkovajs/core';
import type { z } from 'zod';

// The prototype of the workflow nodes (#922). It uses only the public API of
// `@zelkovajs/core`. docs/decisions/0013-workflow-nodes.md states the design and its limits.

/** What a node with several exits returns: the name of the exit, and the data for the next node. */
export class Exit<N extends string, D> {
  constructor(
    readonly exit: N,
    readonly data: D,
  ) {}
}

export function exit<N extends string, D>(name: N, data: D): Exit<N, D> {
  return new Exit(name, data);
}

/** What a node sees. The names of its steps and waits start with the name of the node run. */
export interface NodeContext<I> extends WorkflowContext {
  /** The input of the run. */
  readonly input: I;
  /** The name of a model call in this node run. The public API gives no way to add the prefix to `LlmClient`. */
  scoped(name: string): string;
}

// #region types
type Fn = (...args: never[]) => unknown;
/** The nodes of a workflow class: each public method except `run`. */
type NodeName<W> = { [K in keyof W]: K extends 'run' ? never : W[K] extends Fn ? K : never }[keyof W] & string;
/** The data that a node takes: its first parameter. */
type Taken<M> = M extends Fn ? (Parameters<M> extends [infer D, ...unknown[]] ? D : unknown) : never;
type Returned<M> = M extends Fn ? Awaited<ReturnType<M>> : never;
/** Each node that takes the data `D`. `end` takes only the result of the run. */
type Target<W, O, D> = { [K in NodeName<W>]: [D] extends [Taken<W[K]>] ? K : never }[NodeName<W>] | ([D] extends [O] ? 'end' : never);
type Exits<W, O, R> = [R] extends [Exit<string, unknown>]
  ? { [N in R['exit']]: Target<W, O, Extract<R, { exit: N }>['data']> }
  : Target<W, O, R>;
/** The flow of the class `W`, for a run with the input `I` and the result `O`. */
export type FlowOf<W, I, O> = { start: Target<W, O, I> } & { [K in NodeName<W>]: Exits<W, O, Returned<W[K]>> };
// #endregion types

/** A flow with no types, as the core reads it: a target, or a target for each exit. */
export type Flow = Record<string, string | Record<string, string>>;

export interface Edge {
  from: string;
  to: string;
  /** Absent for a node with one exit. */
  exit?: string;
}

export function edgesOf(flow: Flow): Edge[] {
  return Object.entries(flow).flatMap(([from, to]) =>
    typeof to === 'string' ? [{ from, to }] : Object.entries(to).map(([exit, target]) => ({ from, to: target, exit })),
  );
}

export function mermaid(flow: Flow): string {
  const shape = (name: string) => (name === 'start' || name === 'end' ? `${name}_([${name}])` : name);
  return ['flowchart TD', ...edgesOf(flow).map(({ from, to, exit }) => `    ${shape(from)} -->${exit === undefined ? '' : `|${exit}|`} ${shape(to)}`)].join('\n');
}

/** The names that an edge connects to `first`, with `first`. */
function connected(edges: readonly Edge[], first: string, from: 'from' | 'to', to: 'from' | 'to'): Set<string> {
  const found = new Set([first]);
  // The loop also visits each name that it adds.
  for (const name of found) for (const edge of edges) if (edge[from] === name) found.add(edge[to]);
  return found;
}

/** The startup checks. `isNode` is true for the name of a method. */
export function checkFlow(flow: Flow, isNode: (name: string) => boolean): void {
  const problems: string[] = [];
  const edges = edgesOf(flow);
  if (typeof flow['start'] !== 'string') problems.push('The flow has no start.');
  if (Object.hasOwn(flow, 'end')) problems.push('The name "end" is the end of the flow, not a node.');
  const nodes = Object.keys(flow).filter((name) => name !== 'start' && name !== 'end');
  for (const name of nodes) if (!isNode(name)) problems.push(`The node "${name}" has no method.`);
  for (const { from, to, exit } of edges) {
    if (to !== 'end' && !nodes.includes(to)) {
      problems.push(`${exit === undefined ? `"${from}"` : `The exit "${exit}" of "${from}"`} goes to "${to}", which is not a node of the flow.`);
    }
  }
  const reached = connected(edges, 'start', 'from', 'to');
  const ending = connected(edges, 'end', 'to', 'from');
  for (const name of nodes) {
    if (!reached.has(name)) problems.push(`Nothing reaches the node "${name}".`);
    if (!ending.has(name)) problems.push(`The node "${name}" has no path to the end.`);
  }
  if (problems.length > 0) throw new ZelkovaError('invalid_input', `The flow has problems:\n- ${problems.join('\n- ')}`, { problems });
}

const FLOWS = new WeakMap<object, Flow>();

/** The flow of a class. The read needs no run and no instance of the class. */
export function flowOf(target: object): Flow {
  return FLOWS.get(target)!;
}

/** `@Workflow` with a flow. It adds `run()`, because the core of today calls only `run()`. */
export function NodeWorkflow<W = never, I extends z.ZodTypeAny = z.ZodTypeAny, O = unknown>(
  options: WorkflowOptions<I> & { flow: FlowOf<W, z.output<I>, O> },
): ClassDecorator {
  const { flow: typed, ...rest } = options;
  const flow = typed as Flow;
  return (target) => {
    const prototype = target.prototype as Record<string, unknown>;
    checkFlow(flow, (name) => Object.hasOwn(prototype, name) && typeof prototype[name] === 'function');
    prototype['run'] = function (this: Nodes, input: unknown, ctx: WorkflowContext) {
      return runFlow(this, flow, input, ctx);
    };
    FLOWS.set(target, flow);
    Workflow(rest)(target);
  };
}

type Nodes = Record<string, (data: unknown, ctx: NodeContext<unknown>) => Promise<unknown>>;

async function runFlow(workflow: Nodes, flow: Flow, input: unknown, ctx: WorkflowContext): Promise<unknown> {
  const visits = new Map<string, number>();
  let node = flow['start'] as string;
  let data = input;
  while (node !== 'end') {
    const visit = (visits.get(node) ?? 0) + 1;
    visits.set(node, visit);
    // A method name holds no dot, so the name of a second node run never equals the name of a different node.
    const scope = visit === 1 ? node : `${node}.${visit}`;
    const returned = await workflow[node]!(data, nodeContext(ctx, scope, input));
    // The step saves the exit and its data, so a replay takes the same edge with the same data.
    const left = await ctx.step(`${scope}/$exit`, async () => {
      const { exit, data } = returned instanceof Exit ? returned : { exit: null, data: returned };
      return data === undefined ? { exit } : { exit, data };
    });
    const targets = flow[node]!;
    const next = left.exit === null ? targets : typeof targets === 'string' ? undefined : targets[left.exit];
    if (typeof next !== 'string') {
      throw new ZelkovaError('non_retryable', `The node "${node}" took the exit "${left.exit ?? ''}", which the flow does not have.`, { node, exit: left.exit });
    }
    node = next;
    data = left.data;
  }
  return data;
}

function nodeContext(ctx: WorkflowContext, scope: string, input: unknown): NodeContext<unknown> {
  const scoped = (name: string) => `${scope}/${name}`;
  let waits = 0;
  const own: Partial<NodeContext<unknown>> = {
    input,
    scoped,
    step: (name, fn, options) => ctx.step(scoped(name), fn, options),
    waitForInput: (options) => ctx.waitForInput({ ...options, name: scoped(options.name ?? `wait-${++waits}`) }),
  };
  // The prototype chain keeps `runId`, `tools` and the getters `signal` and `idempotencyKey`.
  return Object.create(ctx, Object.getOwnPropertyDescriptors(own)) as NodeContext<unknown>;
}
