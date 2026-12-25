import type { RunStatus, SectionList, SectionView, WorkflowDiagram } from './api.js';
import { StatusBadge } from './components.js';
import { Diagram } from './diagram.js';
import { cn } from './lib/utils.js';
import { t } from './messages.js';
import { sectionGraph } from './section-graph.js';
import type { SectionNode } from './section-graph.js';

const PADDING = 12;
const LINE = 20;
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

/** The process of a run as a diagram: the sections that ran, in the order of their first start. */
export function SectionDiagram({ items, status }: { items: SectionList['items']; status: RunStatus }) {
  const { nodes, edges } = sectionGraph(items, status);
  const ended = edges.some((edge) => edge.to === nodes.length + 1);
  const boxes = nodes.map((node) => {
    const lines = linesOf(node);
    return {
      key: node.name,
      height: 2 * PADDING + LINE * (1 + lines.length),
      content: (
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
          {lines.map((line, at) => (
            <p key={at} className="truncate text-xs" style={{ lineHeight: `${LINE}px` }} title={line} data-section-wait>
              {line}
            </p>
          ))}
        </div>
      ),
    };
  });
  const arrows = edges.map(({ from, to, count }) => ({ from, to, label: count > 1 ? `${count}×` : undefined }));
  return <Diagram boxes={boxes} arrows={arrows} {...(ended ? { end: <StatusBadge status={status} /> } : {})} />;
}

/** The workflow itself as a diagram: each section in its code, and each path between them with its condition. */
export function WorkflowDiagramView({ diagram }: { diagram: WorkflowDiagram }) {
  const boxes = diagram.sections.map((name) => ({
    key: name,
    height: 2 * PADDING + LINE,
    content: (
      <p className="h-full truncate rounded-md border bg-card px-3 text-center text-sm font-medium text-card-foreground" style={{ lineHeight: `${2 * PADDING + LINE - 2}px` }} title={name} data-section={name}>
        {name}
      </p>
    ),
  }));
  return <Diagram boxes={boxes} arrows={diagram.arrows.map(({ from, to, when }) => ({ from, to, label: when }))} end={t('workflow.end')} />;
}
