import type { RunStatus, SectionList, SectionView } from './api.js';
import { StatusBadge } from './components.js';
import { cn } from './lib/utils.js';
import { t } from './messages.js';
import { sectionGraph } from './section-graph.js';
import type { SectionNode } from './section-graph.js';

const BOX_WIDTH = 340;
const PADDING = 12;
const LINE = 20;
const GAP = 36;
const PILL_HEIGHT = 36;
/** The space between two arrows at the right side of the boxes. */
const LANE = 44;
/** The most waits that one box names. The box counts the earlier ones. */
const MAX_WAITS = 5;

const BOX_COLORS: Record<SectionView['status'], string> = {
  completed: 'border-primary',
  running: 'border-ring bg-accent text-accent-foreground',
  waiting: 'border-dashed border-foreground bg-accent text-accent-foreground',
  failed: 'border-destructive',
  cancelled: 'border-dashed border-ring text-muted-foreground',
};

function linesOf(node: SectionNode): string[] {
  const earlier = node.waits.slice(0, -MAX_WAITS).reduce((sum, wait) => sum + wait.count, 0);
  return [
    ...(earlier > 0 ? [t('run.section.earlierWaits', { count: earlier })] : []),
    ...node.waits.slice(-MAX_WAITS).map(({ name, tool, status, count }) => {
      const state = t(`run.section.waitStatus.${status}`);
      const wait = tool !== undefined ? t('run.section.approval', { tool, status: state }) : t('run.section.wait', { name, status: state });
      return count === 1 ? wait : t('run.section.waits', { count, wait });
    }),
  ];
}

/**
 * The sections of a run as a diagram: one column of boxes in the order of their first
 * start. An arrow to the next box is straight. Each other arrow, such as the way back of
 * a loop, goes around the boxes at the right side.
 */
export function SectionDiagram({ items, status }: { items: SectionList['items']; status: RunStatus }) {
  const { nodes, edges } = sectionGraph(items, status);
  const ended = edges.some((edge) => edge.to === nodes.length + 1);
  const texts = nodes.map(linesOf);
  const heights = [PILL_HEIGHT, ...texts.map((lines) => 2 * PADDING + LINE * (1 + lines.length)), ...(ended ? [PILL_HEIGHT] : [])];
  const tops: number[] = [];
  let bottom = 1;
  for (const height of heights) {
    tops.push(bottom);
    bottom += height + GAP;
  }
  const middle = (position: number) => tops[position]! + heights[position]! / 2;
  const around = edges.filter((edge) => edge.to !== edge.from + 1);
  const width = BOX_WIDTH + LANE * around.length + 12;
  const center = BOX_WIDTH / 2;

  return (
    <div className="overflow-x-auto">
      <svg width={width} height={bottom - GAP + 1} className="text-muted-foreground" data-section-diagram>
        <defs>
          <marker id="section-arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" orient="auto">
            <path d="M0 0 8 4 0 8z" fill="currentColor" />
          </marker>
        </defs>
        {edges.map(({ from, to, count }) => {
          const lane = around.findIndex((edge) => edge.from === from && edge.to === to);
          const straight = lane === -1;
          // The arrow leaves below the middle of a box and arrives above it, so a box can point at itself.
          const start = straight ? tops[from]! + heights[from]! : middle(from) + 8;
          const finish = straight ? tops[to]! : middle(to) - 8;
          const x = straight ? center : BOX_WIDTH + LANE * (lane + 0.5);
          return (
            <g key={`${from}-${to}`} data-section-edge={`${from}-${to}`} data-count={count}>
              <path
                d={straight ? `M${x} ${start}V${finish}` : `M${BOX_WIDTH} ${start}H${x}V${finish}H${BOX_WIDTH}`}
                fill="none"
                stroke="currentColor"
                markerEnd="url(#section-arrow)"
              />
              {count > 1 && (
                <text x={x + 5} y={(start + finish) / 2 + 4} className="fill-foreground text-xs">
                  {count}×
                </text>
              )}
            </g>
          );
        })}
        <foreignObject x={0} y={tops[0]} width={BOX_WIDTH} height={PILL_HEIGHT}>
          <p className="flex h-full items-center justify-center text-sm">{t('run.section.start')}</p>
        </foreignObject>
        {nodes.map((node, index) => (
          <foreignObject key={node.name} x={0} y={tops[index + 1]} width={BOX_WIDTH} height={heights[index + 1]}>
            <div
              className={cn('h-full rounded-md border bg-card px-3 text-sm text-card-foreground', BOX_COLORS[node.status])}
              style={{ paddingBlock: PADDING - 1, lineHeight: `${LINE}px` }}
              data-section={node.name}
              data-section-status={node.status}
            >
              <p className="flex justify-between gap-3">
                <span className="truncate font-medium" title={node.name}>
                  {node.name}
                </span>
                <span className="shrink-0">
                  {t(`run.section.status.${node.status}`)}
                  {node.runs > 1 && `, ${t('run.section.runs', { count: node.runs })}`}
                </span>
              </p>
              {texts[index]!.map((line, at) => (
                <p key={at} className="truncate text-xs" style={{ lineHeight: `${LINE}px` }} title={line} data-section-wait>
                  {line}
                </p>
              ))}
            </div>
          </foreignObject>
        ))}
        {ended && (
          <foreignObject x={0} y={tops[nodes.length + 1]} width={BOX_WIDTH} height={PILL_HEIGHT}>
            <div className="flex h-full items-center justify-center" data-section-end>
              <StatusBadge status={status} />
            </div>
          </foreignObject>
        )}
      </svg>
    </div>
  );
}
