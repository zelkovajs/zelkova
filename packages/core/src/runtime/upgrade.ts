import { standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { CancelReason, Clock, OutputLine, RunId } from '../contracts/index.js';
import { createLogger } from '../logger/index.js';
import type { StoreContribution, SystemStore } from '../store/index.js';

import { queueName } from './execution.js';
import { FINISHED_STATUSES, createRunRecords } from './records.js';
import type { RunRow } from './records.js';

/** The cancel reason of each unfinished run of a workflow version that the new code does not have. */
export const UPGRADE_REASON = 'upgrade' satisfies CancelReason;

/** One workflow of the new code, as the upgrade hook needs it. */
export interface UpgradeWorkflow {
  name: string;
  version: number;
  /** The retention in milliseconds, or `undefined` for `runtime.defaultRetention`. */
  retentionMs?: number | undefined;
}

/**
 * What the upgrade hook of the runtime knows about the new code. `zelkova migrate`
 * reads it from the application module.
 */
export interface RuntimeUpgrade {
  /** Each workflow of the new code, with its version. */
  workflows: readonly UpgradeWorkflow[];
  /** `runtime.defaultRetention` of the new configuration, in milliseconds. */
  defaultRetentionMs: number;
}

export interface CancelOutdatedRunsOptions extends RuntimeUpgrade {
  /**
   * Cancels the engine workflow of each run that the hook cancelled. Without it, each
   * run stops at its next status check.
   */
  cancelEngine?(runIds: readonly RunId[]): Promise<void>;
  clock?: Clock;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
}

const UNFINISHED = ['queued', 'running', 'waiting'] as const;

/**
 * SPECS.md, section "Router and runs", part "4. Behavior" (Upgrades). Cancels each
 * unfinished run whose `workflow@version` is not in the new code, with the reason
 * `upgrade`. A run of a workflow that the new code does not have is in the same group.
 * Each cancel is the guarded change of `runs.cancel`, so it also cancels the open wait.
 * @returns the IDs of the runs that this call cancelled.
 */
export async function cancelOutdatedRuns(store: SystemStore, options: CancelOutdatedRunsOptions): Promise<RunId[]> {
  const out = options.out ?? standardOutput;
  const current = new Set(options.workflows.map((workflow) => queueName(workflow)));
  const retention = new Map(options.workflows.map((workflow) => [workflow.name, workflow.retentionMs]));
  const rows = await store.db.selectFrom('runs').selectAll().where('status', 'in', [...UNFINISHED]).orderBy('id').execute();
  const outdated = rows.filter((row) => !current.has(queueName({ name: row.workflow, version: row.workflow_version })));
  if (outdated.length === 0) return [];

  const cancelled = await cancelRunRows(store, outdated, {
    reason: UPGRADE_REASON,
    retentionMs: (row) => retention.get(row.workflow) ?? options.defaultRetentionMs,
    ...(options.cancelEngine !== undefined ? { cancelEngine: options.cancelEngine } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    out,
  });
  writeLine(out, 'runtime', 'info', 'The upgrade cancelled the unfinished runs of old workflow versions.', { runs: cancelled.length });
  return cancelled;
}

/** How `cancelRunRows` cancels each run. */
export interface CancelRunRowsOptions {
  reason: CancelReason;
  /** The retention of the cancelled run, in milliseconds. */
  retentionMs(row: RunRow): number;
  /** Cancels the engine workflow of each cancelled run. Without it, each run stops at its next status check. */
  cancelEngine?(runIds: readonly RunId[]): Promise<void>;
  clock?: Clock;
  out: OutputLine;
}

/**
 * Cancels each unfinished run of the rows with the reason. Each cancel is the guarded
 * change of `runs.cancel`, so it also cancels the open wait. The `upgrade` hook and
 * `zelkova keys reset` use it. The function writes no data, so the store needs no
 * encryption.
 * @returns the IDs of the runs that this call cancelled.
 */
export async function cancelRunRows(
  store: Pick<SystemStore, 'db' | 'transaction' | 'crypto'>,
  rows: readonly RunRow[],
  options: CancelRunRowsOptions,
): Promise<RunId[]> {
  const { out } = options;
  // The `run.state` entries hold no data. The logger of the hook writes nothing to standard output.
  const logger = createLogger({ store, settings: { stdout: false }, out });
  const records = createRunRecords({ store, logger, clock: options.clock ?? systemClock });
  const cancelled: RunId[] = [];
  try {
    for (const first of rows) {
      let row: RunRow | undefined = first;
      // If the status changed first, the loop reads the run again and tries again, as `runs.cancel` does.
      while (row !== undefined && !FINISHED_STATUSES.includes(row.status)) {
        const id = row.id as RunId;
        const changed = await records.transition({
          id,
          workflow: row.workflow,
          from: row.status,
          to: 'cancelled',
          cancelReason: options.reason,
          retentionMs: options.retentionMs(row),
        });
        if (changed) {
          cancelled.push(id);
          break;
        }
        row = await records.read(id);
      }
    }
  } finally {
    await logger.close();
  }

  if (cancelled.length > 0 && options.cancelEngine !== undefined) {
    // The run records are final now. If the engine call fails, each run stops at its next status check.
    try {
      await options.cancelEngine(cancelled);
    } catch (error) {
      writeLine(out, 'runtime', 'warn', 'The engine did not cancel the workflows of the cancelled runs. Each run stops at its next check.', {
        runs: cancelled.length,
        reason: options.reason,
        error: (error as Error).message,
      });
    }
  }
  return cancelled;
}

/**
 * Adds the cancel of outdated runs to the upgrade hook of a runtime contribution. The
 * cancel runs after the hook of the contribution, so the tables of the engine exist.
 */
export function withUpgradeCancel(contribution: StoreContribution, options: CancelOutdatedRunsOptions): StoreContribution {
  const before = contribution.upgrade;
  return {
    ...contribution,
    async upgrade(store) {
      await before?.(store);
      await cancelOutdatedRuns(store, options);
    },
  };
}
