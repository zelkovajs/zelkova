import { sql } from 'kysely';

import { RUN_STATUSES } from '../contracts/index.js';
import type { Clock, InstanceView, LoggerHealth, RunStats, RunStatus } from '../contracts/index.js';
import type { SystemStore } from '../store/index.js';

/**
 * Reads `runs.stats()` for the console's System page: the run counts by status, the age
 * of the oldest queued run and each row of the `instances` table.
 *
 * The state of an instance uses the time of the database, `now()`, as the sweeper does.
 * So the console and the sweeper agree on which instance is lost.
 */
export async function readRunStats(store: Pick<SystemStore, 'db'>, clock: Clock, instanceTimeoutMs: number): Promise<RunStats> {
  const { db } = store;
  const counts = await db
    .selectFrom('runs')
    .select(['status', (eb) => eb.fn.countAll<string>().as('n')])
    .groupBy('status')
    .execute();
  const byStatus = Object.fromEntries(RUN_STATUSES.map((status) => [status, 0])) as Record<RunStatus, number>;
  for (const row of counts) byStatus[row.status] = Number(row.n);

  let oldestQueuedSeconds: number | null = null;
  if (byStatus.queued > 0) {
    // A run ID is a ULID, so the smallest queued ID is the oldest queued run. The run gauges use the same clock.
    const oldest = await db.selectFrom('runs').select('created_at').where('status', '=', 'queued').orderBy('id').limit(1).executeTakeFirst();
    if (oldest !== undefined) oldestQueuedSeconds = Math.max(0, (clock.now().getTime() - new Date(oldest.created_at).getTime()) / 1_000);
  }

  const rows = await db
    .selectFrom('instances')
    .select(['id', 'host', 'version', 'started_at', 'last_seen_at', 'running', 'logger', 'stopped_at'])
    .select(sql<boolean>`last_seen_at < now() - ${instanceTimeoutMs} * interval '1 millisecond'`.as('late'))
    .orderBy('id')
    .execute();
  const instances = rows.map(
    (row): InstanceView => ({
      id: row.id,
      host: row.host,
      version: row.version,
      startedAt: new Date(row.started_at).toISOString(),
      lastSeenAt: new Date(row.last_seen_at).toISOString(),
      running: row.running,
      state: row.stopped_at !== null ? 'stopped' : row.late ? 'lost' : 'live',
      logger: (row.logger ?? null) as LoggerHealth | null,
    }),
  );
  return { byStatus, oldestQueuedSeconds, instances };
}
