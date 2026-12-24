import { ZelkovaError } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';
import type { LogEntry, RunView } from '@zelkovajs/core/contracts';

// The prototype of the named sections (#924). It uses only the public API of `@zelkovajs/core`.
// docs/decisions/0013-workflow-nodes.md states the design and its limits.

/** Runs `fn` as a named part of the run, and returns its value. */
export type Section = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

const MARK = /^section-(\d+)\/(.+)\/(start|completed|failed)$/;

/**
 * The sections of one execution of `run()`. Each section saves one step at its start and
 * one at its end. The names of the other steps, waits and model calls do not change.
 */
export function sections(ctx: WorkflowContext): Section {
  let count = 0;
  let open: string | undefined;
  return async (name, fn) => {
    if (!/^\S(.*\S)?$/.test(name)) throw new ZelkovaError('invalid_input', 'A section needs a name of one line, with no space at its ends.', { section: name });
    // The marks give the section of a step only by order. So two sections cannot be open at the same time.
    if (open !== undefined) throw new ZelkovaError('invalid_input', `The section "${name}" starts while the section "${open}" is open.`, { section: name, open });
    open = name;
    // The number makes each name unique, so a section can run again in a loop.
    const number = ++count;
    const mark = (event: string) => ctx.step(`section-${number}/${name}/${event}`, async () => null);
    try {
      await mark('start');
      const value = await fn();
      await mark('completed');
      return value;
    } catch (error) {
      // A run that stopped refuses each new step. The status of the run then gives the status of the section.
      await mark('failed').catch(() => {});
      throw error;
    } finally {
      open = undefined;
    }
  };
}

export interface SectionRun {
  name: string;
  status: 'completed' | 'running' | 'waiting' | 'failed' | 'cancelled';
  /** What the section waited for, in order: the name of each wait, or the tool of each approval. */
  waits: string[];
}

/**
 * The section runs of a run, in order. `entries` are the `step`, `wait` and `tool.call`
 * entries of its log, the oldest first. An entry between the start and the end of a
 * section belongs to that section.
 */
export function sectionRuns(entries: readonly LogEntry[], status: RunView['status']): SectionRun[] {
  const runs = new Map<string, SectionRun>();
  let open: SectionRun | undefined;
  for (const { kind, name = '', outcome, meta } of entries) {
    const mark = kind === 'step' && outcome === 'ok' ? MARK.exec(name) : null;
    if (mark !== null) {
      const [, number, section, event] = mark as unknown as [string, string, string, 'start' | 'completed' | 'failed'];
      // A crash can log a mark twice. The section then exists already.
      if (event === 'start' && !runs.has(number)) runs.set(number, { name: section, status: unfinished(status), waits: [] });
      const run = runs.get(number);
      if (run !== undefined && event !== 'start') run.status = event;
      open = event === 'start' ? run : undefined;
    } else if (kind === 'wait' && meta?.['event'] === 'opened') {
      open?.waits.push(/\/tool-\d+-\d+\/approval$/.test(name) ? APPROVAL : name);
    } else if (kind === 'tool.call' && meta?.['approver'] !== undefined && open?.waits.at(-1) === APPROVAL) {
      // The log of an approval wait does not name its tool. The call after the answer names it.
      // A declined call has no such entry, and a retry of the call has more than one. So only the last wait gets the name.
      open.waits[open.waits.length - 1] = `approval of ${name}`;
    }
  }
  return [...runs.values()];
}

const APPROVAL = 'approval of a tool call';

/** The status of a section with no end mark: the run is in it, or the run stopped in it. */
function unfinished(status: RunView['status']): SectionRun['status'] {
  if (status === 'waiting' || status === 'cancelled') return status;
  return status === 'queued' || status === 'running' ? 'running' : 'failed';
}

const STYLES: Record<SectionRun['status'], string> = {
  completed: 'fill:#dcfce7,stroke:#16a34a,color:#14532d',
  running: 'fill:#dbeafe,stroke:#2563eb,color:#1e3a8a',
  waiting: 'fill:#fef3c7,stroke:#d97706,color:#78350f',
  failed: 'fill:#fee2e2,stroke:#dc2626,color:#7f1d1d',
  cancelled: 'fill:#f3f4f6,stroke:#6b7280,color:#374151',
};

/** The Mermaid diagram of a run. Each section name gives one box, so a loop goes back to its box. */
export function runDiagram(entries: readonly LogEntry[], status: RunView['status']): string {
  const boxes = new Map<string, SectionRun[]>();
  const path = ['start_'];
  for (const run of sectionRuns(entries, status)) {
    boxes.set(run.name, [...(boxes.get(run.name) ?? []), run]);
    path.push(`s${[...boxes.keys()].indexOf(run.name) + 1}`);
  }
  const ended = status === 'succeeded' || status === 'failed' || status === 'cancelled';
  if (ended) path.push('end_');

  const nodes = [...boxes].map(([name, runs], index) => {
    const last = runs.at(-1)!.status;
    const lines = [name, runs.length === 1 ? last : `${last}, ${runs.length} runs`, ...counted(runs.flatMap((run) => run.waits)).map(([wait, n]) => `waited for: ${wait}${times(n)}`)];
    return `    s${index + 1}["${lines.map(escaped).join('<br/>')}"]:::${last}`;
  });
  const edges = counted(path.slice(1).map((to, index) => `${path[index]} ${to}`)).map(([edge, n]) => {
    const [from, to] = edge.split(' ');
    return `    ${from} -->${n === 1 ? '' : `|${n} times|`} ${to}`;
  });
  const styles = [...new Set([...boxes.values()].map((runs) => runs.at(-1)!.status))].map((name) => `    classDef ${name} ${STYLES[name]}`);
  return ['flowchart TD', '    start_([start])', ...nodes, ...(ended ? [`    end_([${status}])`] : []), ...edges, ...styles].join('\n');
}

function counted(items: readonly string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts];
}

function times(n: number): string {
  return n === 1 ? '' : ` × ${n}`;
}

/** Mermaid reads quotes, `<`, `&` and `#` in a label. A name can hold them. */
function escaped(text: string): string {
  return text.replace(/["<>&#`]/g, (char) => `#${char.codePointAt(0)};`);
}
