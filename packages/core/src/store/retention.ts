import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import { standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { Clock, OutputLine, Timer } from '../contracts/index.js';

import type { Database } from './database.js';
import { tryHoldAdvisoryLock } from './locks.js';
import type { HeldLock } from './locks.js';
import { resolveStoreSettings } from './settings.js';
import type { StoreSettingsInput } from './settings.js';
import type { RetentionTarget, StoreContribution } from './types.js';

/** The advisory lock that one instance holds while it runs the retention job. */
export const RETENTION_LOCK = 'zelkova.retention';

/** Why the job stopped its work on one target. */
export type RetentionTargetEnd =
  /** No expired row remains. */
  | 'done'
  /** The hook of the target failed. The job kept the batch for the next run. */
  | 'hook_failed'
  /** A query failed. The next run continues. */
  | 'failed'
  /** The run used all of `store.retention.maxRuntime`. */
  | 'time'
  /** The job stopped, or it lost its lock. */
  | 'stopped';

export interface RetentionTargetResult {
  module: string;
  table: string;
  /** The number of batches that the job deleted and committed. */
  batches: number;
  /** The number of rows that the job deleted. A cascade from these rows is not in the count. */
  deleted: number;
  end: RetentionTargetEnd;
}

export interface RetentionResult {
  /** `false` if a different instance held the lock, so this instance did not run the job. */
  ran: boolean;
  targets: RetentionTargetResult[];
}

export interface RetentionRunOptions {
  db: Kysely<Database>;
  /** Each contribution. The job reads the `retention` targets of each one. */
  contributions: readonly StoreContribution[];
  batchSize: number;
  maxRuntimeMs: number;
  clock?: Clock;
  out?: OutputLine;
  /** If the signal aborts, the job ends after the current batch. */
  signal?: AbortSignal;
}

/**
 * Runs the retention job once, as SPECS.md states. The job takes the advisory lock
 * `zelkova.retention`, and it does not wait for it. Then, for each target, it deletes
 * the rows with `purge_after` before now, in batches. Each batch commits on its own,
 * so an interrupted run keeps its deleted batches, and the next run continues.
 *
 * The job calls the `beforeDelete` hook of a target with the IDs of each batch, the
 * database and the time of the batch. If the hook throws, the job keeps the batch and goes to the next target. The next run tries
 * the batch again.
 *
 * The job never throws for a failed query. It writes a warning, and the next run continues.
 */
export async function runRetention(options: RetentionRunOptions): Promise<RetentionResult> {
  const clock = options.clock ?? systemClock;
  const out = options.out ?? standardOutput;
  const targets = options.contributions.flatMap((contribution) =>
    (contribution.retention ?? []).map((target) => ({ module: contribution.module, target })),
  );
  if (targets.length === 0 || isAborted(options.signal)) return { ran: false, targets: [] };

  let lock: HeldLock | null;
  try {
    lock = await tryHoldAdvisoryLock(options.db, RETENTION_LOCK);
  } catch (error) {
    writeLine(out, 'store', 'warn', 'The retention job cannot take its lock. The next run tries again.', {
      error: (error as Error).message,
    });
    return { ran: false, targets: [] };
  }
  if (lock === null) return { ran: false, targets: [] };

  const deadline = clock.now().getTime() + options.maxRuntimeMs;
  const results: RetentionTargetResult[] = [];
  try {
    for (const { module, target } of targets) {
      const result: RetentionTargetResult = { module, table: target.table, batches: 0, deleted: 0, end: 'done' };
      results.push(result);
      for (;;) {
        if (isAborted(options.signal) || !(await lock.check())) {
          result.end = 'stopped';
          break;
        }
        if (clock.now().getTime() >= deadline) {
          result.end = 'time';
          break;
        }
        // The read, the hook and the delete of one batch use the same time.
        const now = clock.now();
        let ids: unknown[];
        try {
          ids = await expiredIds(options.db, target, now, options.batchSize);
        } catch (error) {
          result.end = 'failed';
          writeLine(out, 'store', 'warn', 'The retention job cannot read the expired rows. The next run continues.', {
            module,
            table: target.table,
            error: (error as Error).message,
          });
          break;
        }
        if (ids.length === 0) break;
        if (target.beforeDelete !== undefined) {
          try {
            await target.beforeDelete(ids.map(String), { db: options.db, now });
          } catch (error) {
            result.end = 'hook_failed';
            writeLine(out, 'store', 'warn', 'The before-delete hook of a retention target failed. The job keeps the batch for the next run.', {
              module,
              table: target.table,
              error: (error as Error).message,
            });
            break;
          }
        }
        try {
          result.deleted += await deleteBatch(options.db, target, ids, now);
          result.batches += 1;
        } catch (error) {
          result.end = 'failed';
          writeLine(out, 'store', 'warn', 'The retention job cannot delete a batch. The next run continues.', {
            module,
            table: target.table,
            error: (error as Error).message,
          });
          break;
        }
        // A short batch was the last one.
        if (ids.length < options.batchSize) break;
      }
      if (result.end === 'stopped' || result.end === 'time') {
        // The other targets wait for the next run too.
        for (const rest of targets.slice(results.length)) {
          results.push({ module: rest.module, table: rest.target.table, batches: 0, deleted: 0, end: result.end });
        }
        break;
      }
    }
  } finally {
    await lock.release().catch(() => {});
  }
  return { ran: true, targets: results };
}

/** A function, so that TypeScript does not narrow `aborted` across an `await`. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function idColumnOf(target: RetentionTarget): string {
  return target.idColumn ?? 'id';
}

async function expiredIds(db: Kysely<Database>, target: RetentionTarget, now: Date, limit: number): Promise<unknown[]> {
  const id = idColumnOf(target);
  const { rows } = await sql<{ id: unknown }>`
    select ${sql.ref(id)} as id from ${sql.table(target.table)}
    where ${sql.ref(target.column)} < ${now}
    limit ${limit}
  `.execute(db);
  return rows.map((row) => row.id);
}

/**
 * Deletes one batch in one statement, so the batch commits on its own. The statement
 * checks `purge_after` again, so a row that got a later purge time stays.
 */
async function deleteBatch(db: Kysely<Database>, target: RetentionTarget, ids: readonly unknown[], now: Date): Promise<number> {
  const result = await sql`
    delete from ${sql.table(target.table)}
    where ${sql.ref(idColumnOf(target))} in (${sql.join(ids)}) and ${sql.ref(target.column)} < ${now}
  `.execute(db);
  return Number(result.numAffectedRows ?? 0n);
}

export interface RetentionJobOptions {
  db: Kysely<Database>;
  contributions: readonly StoreContribution[];
  /** The `store` section of the configuration. The job reads `store.retention`. */
  settings?: StoreSettingsInput;
  clock?: Clock;
  out?: OutputLine;
  /** Receives the result of each run. For tests. */
  onRun?: (result: RetentionResult) => void;
}

/** A retention job that `startRetentionJob` started. */
export interface RetentionJob {
  /** Ends the schedule. If a run is active, it ends after its current batch, and `stop` waits for it. */
  stop(): Promise<void>;
}

/**
 * Starts the retention job on this instance. After each `store.retention.interval`,
 * the job runs once. Each instance starts the job, and the lock lets only one
 * instance run it at a time. The first run comes one interval after the start, so
 * the job does not slow the startup.
 */
export function startRetentionJob(options: RetentionJobOptions): RetentionJob {
  const settings = resolveStoreSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const out = options.out ?? standardOutput;
  const stop = new AbortController();
  let timer: Timer | null = null;
  let current: Promise<void> = Promise.resolve();

  const schedule = (): void => {
    if (stop.signal.aborted) return;
    timer = clock.setTimeout(() => {
      timer = null;
      current = runRetention({
        db: options.db,
        contributions: options.contributions,
        batchSize: settings.retentionBatchSize,
        maxRuntimeMs: settings.retentionMaxRuntimeMs,
        clock,
        out,
        signal: stop.signal,
      }).then(
        (result) => {
          options.onRun?.(result);
          schedule();
        },
        (error: unknown) => {
          writeLine(out, 'store', 'error', 'The retention job failed. The next run tries again.', { error: (error as Error).message });
          schedule();
        },
      );
    }, settings.retentionIntervalMs);
  };
  schedule();

  return {
    async stop() {
      stop.abort();
      timer?.cancel();
      timer = null;
      await current;
    },
  };
}
