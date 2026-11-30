import { sql } from 'kysely';

import { writeLine } from '../contracts/index.js';
import type { Clock, OutputLine, Timer } from '../contracts/index.js';
import type { SystemStore } from '../store/index.js';

/** The instance that a runtime runs as. The application gives it. */
export interface InstanceInfo {
  /** The instance ID. DBOS uses it as the executor ID. */
  id: string;
  /** The host name of the process. */
  host: string;
  /** The version of the application. */
  version: string;
}

/** The row of this instance in the `instances` table, with its heartbeat. */
export interface InstanceRow {
  /** Ends the heartbeat. A write that runs completes first. */
  stop(): Promise<void>;
  /** Sets `stopped_at`, so another instance recovers the remaining runs at its next sweep. */
  markStopped(): Promise<void>;
}

export interface InstanceRowOptions {
  store: Pick<SystemStore, 'db'>;
  instance: InstanceInfo;
  heartbeatMs: number;
  /** The clock of the heartbeat timer. */
  clock: Clock;
  out: OutputLine;
}

/**
 * Writes the row of this instance, and starts the heartbeat. The row and the checks of
 * the sweeper use the time of the database, `now()`. So the clocks of the hosts do not
 * have to agree.
 *
 * A restart with the same ID writes the row again. It clears `stopped_at` and
 * `recovered_at`, because DBOS recovers the runs of the ID at its launch.
 */
export async function startInstanceRow(options: InstanceRowOptions): Promise<InstanceRow> {
  const { store, instance, clock, out } = options;
  const { db } = store;
  const started = await sql<{ started_at: Date }>`
    insert into instances (id, host, version, started_at, last_seen_at)
    values (${instance.id}, ${instance.host}, ${instance.version}, now(), now())
    on conflict (id) do update set host = excluded.host, version = excluded.version,
      started_at = excluded.started_at, last_seen_at = excluded.last_seen_at,
      stopped_at = null, recovered_at = null
    returning started_at`.execute(db);
  const startedAt = started.rows[0]!.started_at;

  // The heartbeat writes the whole row again. So a row that a person deleted comes
  // back. A slow instance that the sweeper recovered clears `recovered_at`: it still
  // runs, so the sweeper recovers it again only after its next loss.
  const beat = async (): Promise<void> => {
    await sql`
      insert into instances (id, host, version, started_at, last_seen_at)
      values (${instance.id}, ${instance.host}, ${instance.version}, ${startedAt}, now())
      on conflict (id) do update set last_seen_at = excluded.last_seen_at, recovered_at = null
      where instances.stopped_at is null`.execute(db);
  };

  let stopped = false;
  let timer: Timer | null = null;
  let current: Promise<void> = Promise.resolve();
  const schedule = (): void => {
    if (stopped) return;
    timer = clock.setTimeout(() => {
      timer = null;
      current = beat().then(schedule, (error: unknown) => {
        writeLine(out, 'runtime', 'warn', 'The heartbeat of the instance failed. The instance tries again at the next heartbeat.', {
          instance: instance.id,
          error: (error as Error).message,
        });
        schedule();
      });
    }, options.heartbeatMs);
  };
  schedule();

  const stop = async (): Promise<void> => {
    stopped = true;
    timer?.cancel();
    timer = null;
    await current;
  };

  return {
    stop,
    async markStopped() {
      await stop();
      await db.updateTable('instances').set({ stopped_at: sql<Date>`now()` }).where('id', '=', instance.id).execute();
    },
  };
}
