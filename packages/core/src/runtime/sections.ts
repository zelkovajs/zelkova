import type { SectionStatus, SectionView, SectionWait } from '../contracts/index.js';

import { SECTION_PREFIX } from './execution.js';
import type { EngineStep } from './executor.js';
import type { WaitRow } from './waits.js';
import type { RunStatus } from './migrations.js';

const OPENED_WAIT = /^\$wait:(.+)#open$/s;

/** The status of a section with no end mark: the run is in it, or the run stopped in it. */
function openStatus(run: RunStatus): SectionStatus {
  if (run === 'waiting' || run === 'cancelled') return run;
  return run === 'queued' || run === 'running' ? 'running' : 'failed';
}

/**
 * Makes the sections of a run from the steps that the engine saved. A section starts at
 * its mark `$section:<n>:start` and ends at `$section:<n>:end`. Each wait that opened
 * between the two marks belongs to the section.
 */
export function sectionViews(
  run: RunStatus,
  engineSteps: readonly EngineStep[],
  waits: readonly Pick<WaitRow, 'name' | 'status' | 'tool'>[],
): Array<SectionView & { waits: SectionWait[] }> {
  const rows = new Map(waits.map((wait) => [wait.name, wait]));
  const views: Array<SectionView & { waits: SectionWait[] }> = [];
  let open: (typeof views)[number] | undefined;
  for (const { name, output } of engineSteps) {
    if (name.startsWith(SECTION_PREFIX)) {
      if (name.endsWith(':start')) {
        open = { name: (output as { name: string }).name, status: openStatus(run), waits: [] };
        views.push(open);
      } else if (open !== undefined) {
        open.status = (output as { ok: boolean }).ok ? 'completed' : 'failed';
        open = undefined;
      }
      continue;
    }
    // A re-login wait that did not open has no row.
    const wait = rows.get(OPENED_WAIT.exec(name)?.[1] ?? '');
    if (wait !== undefined) open?.waits.push({ name: wait.name, status: wait.status, ...(wait.tool !== null ? { tool: wait.tool } : {}) });
  }
  return views;
}
