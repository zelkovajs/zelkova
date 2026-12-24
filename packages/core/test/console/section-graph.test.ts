import { describe, expect, it } from 'vitest';

import type { SectionView } from '../../console/src/app/api.js';
import { arrowLanes, sectionGraph } from '../../console/src/app/section-graph.js';

const done = (name: string): SectionView => ({ name, status: 'completed' });

describe('sectionGraph', () => {
  it('gives a straight path from the start to the end', () => {
    expect(sectionGraph([done('A'), done('B')], 'succeeded')).toEqual({
      nodes: [
        { name: 'A', status: 'completed', runs: 1, waits: [] },
        { name: 'B', status: 'completed', runs: 1, waits: [] },
      ],
      edges: [
        { from: 0, to: 1, count: 1 },
        { from: 1, to: 2, count: 1 },
        { from: 2, to: 3, count: 1 },
      ],
    });
  });

  it('goes back to the box of a loop, counts each arrow, and shows the last status', () => {
    const items: SectionView[] = [done('A'), done('B'), done('A'), done('B'), done('A'), { name: 'C', status: 'running' }];
    const { nodes, edges } = sectionGraph(items, 'running');
    expect(nodes.map(({ name, status, runs }) => [name, status, runs])).toEqual([['A', 'completed', 3], ['B', 'completed', 2], ['C', 'running', 1]]);
    // The run is not finished, so no arrow goes to the end.
    expect(edges).toEqual([
      { from: 0, to: 1, count: 1 },
      { from: 1, to: 2, count: 2 },
      { from: 2, to: 1, count: 2 },
      { from: 1, to: 3, count: 1 },
    ]);
  });

  it('points a section at itself when it runs two times in a row', () => {
    expect(sectionGraph([done('A'), done('A')], 'failed').edges).toEqual([
      { from: 0, to: 1, count: 1 },
      { from: 1, to: 1, count: 1 },
      { from: 1, to: 2, count: 1 },
    ]);
  });

  it('counts the approvals of one tool with one status together, and no other waits', () => {
    const approval = (name: string, status: 'open' | 'answered') => ({ name, status, tool: 'send' });
    const items: SectionView[] = [
      { name: 'A', status: 'waiting', waits: [{ name: 'x', status: 'answered' }, { name: 'y', status: 'answered' }, approval('1', 'answered'), approval('2', 'answered'), approval('3', 'open')] },
    ];
    expect(sectionGraph(items, 'waiting').nodes[0]!.waits.map(({ name, count }) => [name, count])).toEqual([['x', 1], ['y', 1], ['1', 2], ['3', 1]]);
  });
});

describe('arrowLanes', () => {
  const lanes = (...arrows: [number, number][]) => arrowLanes(arrows.map(([from, to]) => ({ from, to }))).map((lane) => lane.map(({ from, to }) => `${from}-${to}`));

  it('needs no lane for an arrow to the next box', () => {
    expect(lanes([0, 1], [1, 2])).toEqual([]);
  });

  it('puts the shorter arrow nearer to the boxes', () => {
    expect(lanes([1, 5], [2, 4], [3, 3])).toEqual([['3-3'], ['2-4'], ['1-5']]);
  });

  it('shares a lane only between arrows with no common box, also for the way back of a loop', () => {
    expect(lanes([1, 3], [4, 6])).toEqual([['1-3', '4-6']]);
    expect(lanes([1, 3], [3, 5])).toEqual([['1-3'], ['3-5']]);
    expect(lanes([4, 3], [1, 3], [4, 6])).toEqual([['4-3'], ['1-3', '4-6']]);
  });
});
