import { isFinished } from './api.js';
import type { RunStatus, SectionView, SectionWait } from './api.js';

/** One box of the diagram: each section name gives one box. */
export interface SectionNode {
  name: string;
  /** The status of the last time that the section ran. */
  status: SectionView['status'];
  /** How often the section ran. */
  runs: number;
  /** The waits of the section. Approvals of one tool with one status count as one item. */
  waits: Array<SectionWait & { count: number }>;
}

/**
 * An arrow of the diagram. The position 0 is the start, and the position `n` is the box
 * `nodes[n - 1]`. The position after the last box is the end of the run.
 */
export interface SectionEdge {
  from: number;
  to: number;
  count: number;
}

/** Makes the boxes and the arrows of the diagram from the path of a run. A loop goes back to its box. */
export function sectionGraph(items: readonly SectionView[], run: RunStatus): { nodes: SectionNode[]; edges: SectionEdge[] } {
  const nodes: SectionNode[] = [];
  const positions = new Map<string, number>();
  const path = [0];
  for (const { name, status, waits = [] } of items) {
    if (!positions.has(name)) positions.set(name, nodes.push({ name, status, runs: 0, waits: [] }));
    const position = positions.get(name)!;
    const node = nodes[position - 1]!;
    node.status = status;
    node.runs += 1;
    for (const wait of waits) {
      const same = wait.tool === undefined ? undefined : node.waits.find((other) => other.tool === wait.tool && other.status === wait.status);
      if (same !== undefined) same.count += 1;
      else node.waits.push({ ...wait, count: 1 });
    }
    path.push(position);
  }
  if (isFinished(run)) path.push(nodes.length + 1);

  const edges: SectionEdge[] = [];
  for (const [index, to] of path.slice(1).entries()) {
    const from = path[index]!;
    const same = edges.find((edge) => edge.from === from && edge.to === to);
    if (same !== undefined) same.count += 1;
    else edges.push({ from, to, count: 1 });
  }
  return { nodes, edges };
}

/**
 * Puts each arrow that does not go to the next box into a lane at the right side of the
 * boxes. A shorter arrow gets a lane nearer to the boxes. Two arrows share a lane only if
 * they have no common box. Otherwise they look like one line.
 */
export function arrowLanes<T extends { from: number; to: number }>(arrows: readonly T[]): T[][] {
  const meet = (a: T, b: T) => Math.min(a.from, a.to) <= Math.max(b.from, b.to) && Math.min(b.from, b.to) <= Math.max(a.from, a.to);
  const lanes: T[][] = [];
  for (const arrow of arrows.filter(({ from, to }) => to !== from + 1).sort((a, b) => Math.abs(a.to - a.from) - Math.abs(b.to - b.from))) {
    const free = lanes.find((lane) => !lane.some((other) => meet(arrow, other)));
    if (free !== undefined) free.push(arrow);
    else lanes.push([arrow]);
  }
  return lanes;
}
