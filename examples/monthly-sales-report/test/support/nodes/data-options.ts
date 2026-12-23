import type { FlowOf, NodeContext } from './nodes.js';
import { exit } from './nodes.js';

// Only `tsc` reads this file. Each `@ts-expect-error` fails the typecheck if the
// compiler does not find the error. docs/decisions/0013-workflow-nodes.md compares the
// three ways to give data to a node, and quotes the errors.

interface Report {
  path: string;
}
type Input = { supplier: boolean };

// Option 1, the choice: the data travels on the edge.
class OnTheEdge {
  async load(input: Input) {
    return input.supplier ? exit('withSupplier', { rows: [1] }) : exit('salesOnly', { rows: [1], report: null });
  }
  async supplier({ rows }: { rows: number[] }) {
    return { rows, report: { path: 'a' } };
  }
  async draft({ report }: { rows: number[]; report: Report | null }) {
    // @ts-expect-error -- the run possibly skipped the node `supplier`.
    return report.path;
  }
}
type EdgeFlow = FlowOf<OnTheEdge, Input, string>;
const rest = { supplier: 'draft', draft: 'end' } as const;
export const good: EdgeFlow = { start: 'load', load: { withSupplier: 'supplier', salesOnly: 'draft' }, ...rest };
// @ts-expect-error -- the flow names an unknown node.
export const unknownNode: EdgeFlow = { start: 'load', load: { withSupplier: 'suplier', salesOnly: 'draft' }, ...rest };
// @ts-expect-error -- the flow has a wrong exit name.
export const wrongExit: EdgeFlow = { start: 'load', load: { withSuplier: 'supplier', salesOnly: 'draft' }, ...rest };
// @ts-expect-error -- the flow has no target for an exit.
export const missingExit: EdgeFlow = { start: 'load', load: { withSupplier: 'supplier' }, ...rest };
// @ts-expect-error -- the exit `withSupplier` carries no `report`, and `draft` takes one.
export const wrongData: EdgeFlow = { start: 'load', load: { withSupplier: 'draft', salesOnly: 'draft' }, ...rest };
// @ts-expect-error -- the flow does not have the node `draft`.
export const missingNode: EdgeFlow = { start: 'load', load: { withSupplier: 'supplier', salesOnly: 'draft' }, supplier: 'draft' };

class OptionalParameter {
  async load() {
    return { rows: [1] };
  }
  async draft(data?: { text: string }) {
    return data?.text ?? '';
  }
}
// @ts-expect-error -- `draft` can run without data, but it does not take the data of `load`.
export const wrongOptional: FlowOf<OptionalParameter, Input, string> = { start: 'load', load: 'draft', draft: 'end' };

// Option 2: a node reads the output of an earlier node by its name.
interface ByReference<W> extends NodeContext<Input> {
  // @ts-expect-error -- the loop of `first` and `second` below makes this type refer to itself.
  output<K extends keyof W>(node: K): Awaited<ReturnType<Extract<W[K], (...args: never[]) => unknown>>> | undefined;
}
export class Reference {
  async load() {
    return { rows: [1] };
  }
  async supplier(ctx: ByReference<Reference>): Promise<Report> {
    // @ts-expect-error -- a false alarm: `load` always runs before this node.
    return { path: String(ctx.output('load').rows) };
  }
  // @ts-expect-error -- two nodes of a loop read each other, so their result types need an annotation.
  async first(ctx: ByReference<Reference>) {
    return { n: ctx.output('second')?.n ?? 0 };
  }
  // @ts-expect-error -- see `first`.
  async second(ctx: ByReference<Reference>) {
    return { n: ctx.output('first')?.n ?? 0 };
  }
}

// Option 3: one state object for all nodes.
interface State {
  rows?: number[];
  report?: Report;
}
export class SharedState {
  async load(state: State) {
    state.rows = [1];
  }
  async draft(state: State) {
    // @ts-expect-error -- a false alarm: `load` always runs before this node.
    return state.rows.length;
  }
}
