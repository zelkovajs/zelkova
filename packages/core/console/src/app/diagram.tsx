import type { ReactNode } from 'react';

import { t } from './messages.js';

const BOX_WIDTH = 340;
const GAP = 36;
const PILL_HEIGHT = 36;
/** The space between two arrows at the right side of the boxes. */
const LANE = 44;
/** The space for the label of an arrow at the right side. */
const LABEL_WIDTH = 170;
const LABEL_HEIGHT = 20;

export interface DiagramBox {
  key: string;
  height: number;
  content: ReactNode;
}

/** An arrow. The position 0 is the start, `n` is `boxes[n - 1]`, and the position after the last box is the end. */
export interface DiagramArrow {
  from: number;
  to: number;
  label?: string | undefined;
}

/**
 * One column of boxes with arrows between them. An arrow to the next box is straight.
 * Each other arrow, such as the way back of a loop, goes around the boxes at the right
 * side, and a shorter arrow stays nearer to the boxes. Without `end`, the diagram has no end.
 */
export function Diagram({ boxes, arrows, end }: { boxes: readonly DiagramBox[]; arrows: readonly DiagramArrow[]; end?: ReactNode }) {
  const heights = [PILL_HEIGHT, ...boxes.map((box) => box.height), ...(end !== undefined ? [PILL_HEIGHT] : [])];
  const tops: number[] = [];
  let bottom = 1;
  for (const height of heights) {
    tops.push(bottom);
    bottom += height + GAP;
  }
  const middle = (position: number) => tops[position]! + heights[position]! / 2;
  // Two arrows share a lane only if they have no common box. Otherwise they look like one line.
  const shared: DiagramArrow[][] = [];
  const overlap = (a: DiagramArrow, b: DiagramArrow) => Math.min(a.from, a.to) <= Math.max(b.from, b.to) && Math.min(b.from, b.to) <= Math.max(a.from, a.to);
  for (const arrow of arrows.filter(({ from, to }) => to !== from + 1).sort((a, b) => Math.abs(a.to - a.from) - Math.abs(b.to - b.from))) {
    const free = shared.find((lane) => !lane.some((other) => overlap(arrow, other)));
    if (free !== undefined) free.push(arrow);
    else shared.push([arrow]);
  }
  const lanes = new Map<DiagramArrow, number>();
  let width = BOX_WIDTH + LANE / 2;
  for (const lane of shared) {
    for (const arrow of lane) lanes.set(arrow, width);
    width += lane.some((arrow) => arrow.label !== undefined) ? LABEL_WIDTH + LANE / 2 : LANE;
  }
  const center = BOX_WIDTH / 2;

  return (
    <div className="overflow-x-auto">
      <svg width={width} height={bottom - GAP + 1} className="text-muted-foreground" data-section-diagram>
        <defs>
          <marker id="section-arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" orient="auto">
            <path d="M0 0 8 4 0 8z" fill="currentColor" />
          </marker>
        </defs>
        {arrows.map((arrow) => {
          const { from, to } = arrow;
          const lane = lanes.get(arrow);
          // The arrow leaves below the middle of a box and arrives above it, so a box can point at itself.
          const d =
            lane === undefined
              ? `M${center} ${tops[from]! + heights[from]!}V${tops[to]!}`
              : `M${from === 0 ? center + 40 : BOX_WIDTH} ${middle(from) + 8}H${lane}V${middle(to) - 8}H${to > boxes.length ? center + 60 : BOX_WIDTH}`;
          return <path key={`${from}-${to}`} d={d} fill="none" stroke="currentColor" markerEnd="url(#section-arrow)" data-section-edge={`${from}-${to}`} />;
        })}
        {arrows.map((arrow) => {
          if (arrow.label === undefined) return null;
          const { from, to, label } = arrow;
          const lane = lanes.get(arrow);
          const y = lane === undefined ? tops[to]! - GAP / 2 : (middle(from) + middle(to)) / 2;
          return (
            <foreignObject key={`${from}-${to}`} x={(lane ?? center) + 5} y={y - LABEL_HEIGHT / 2} width={LABEL_WIDTH - 5} height={LABEL_HEIGHT}>
              <p className="w-fit max-w-full truncate bg-background text-xs text-foreground" style={{ lineHeight: `${LABEL_HEIGHT}px` }} title={label} data-section-edge-label={`${from}-${to}`}>
                {label}
              </p>
            </foreignObject>
          );
        })}
        <foreignObject x={0} y={tops[0]} width={BOX_WIDTH} height={PILL_HEIGHT}>
          <p className="flex h-full items-center justify-center text-sm">{t('run.section.start')}</p>
        </foreignObject>
        {boxes.map(({ key, height, content }, index) => (
          <foreignObject key={key} x={0} y={tops[index + 1]} width={BOX_WIDTH} height={height}>
            {content}
          </foreignObject>
        ))}
        {end !== undefined && (
          <foreignObject x={0} y={tops[boxes.length + 1]} width={BOX_WIDTH} height={PILL_HEIGHT}>
            <div className="flex h-full items-center justify-center text-sm" data-section-end>
              {end}
            </div>
          </foreignObject>
        )}
      </svg>
    </div>
  );
}
