import { sql } from 'kysely';

import { writeLine } from '../contracts/index.js';
import type { Clock, OutputLine, Timer } from '../contracts/index.js';
import type { LoggerHealth } from '../logger/index.js';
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
  /**
   * Ends the heartbeat, and sets `stopped_at`. A heartbeat write that runs completes
   * first. Another instance then recovers the remaining runs at its next sweep. Call it
   * only after the engine stops, because the heartbeat must continue during the drain.
   */
  markStopped(): Promise<void>;
}

/** The state of this instance that the row holds for the console's System page. */
export interface InstanceStatus {
  /** The number of runs that this instance executes now. */
  running: number;
  /** The `health()` of the logger. */
  logger: LoggerHealth;
}

export interface InstanceRowOptions {
  store: Pick<SystemStore, 'db'>;
  instance: InstanceInfo;
  heartbeatMs: number;
  /** The clock of the heartbeat timer. */
  clock: Clock;
  out: OutputLine;
  /**
   * Gives the values of the columns `running` and `logger`. The row and each heartbeat
   * read it again. Without it, the row holds 0 and null.
   */
  status?: () => InstanceStatus;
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
  // The logger column is jsonb. A JSON text with a cast works on PGlite and on a server.
  const columns = (): { running: number; logger: string | null } => {
    const status = options.status?.();
    return { running: status?.running ?? 0, logger: status === undefined ? null : JSON.stringify(status.logger) };
  };
  const first = columns();
  const started = await sql<{ started_at: Date }>`
    insert into instances (id, host, version, started_at, last_seen_at, running, logger)
    values (${instance.id}, ${instance.host}, ${instance.version}, now(), now(), ${first.running}, ${first.logger}::jsonb)
    on conflict (id) do update set host = excluded.host, version = excluded.version,
      started_at = excluded.started_at, last_seen_at = excluded.last_seen_at,
      stopped_at = null, recovered_at = null, running = excluded.running, logger = excluded.logger
    returning started_at`.execute(db);
  const startedAt = started.rows[0]!.started_at;

  // The heartbeat writes the whole row again. So a row that a person deleted comes
  // back. A slow instance that the sweeper recovered clears `recovered_at`: it still
  // runs, so the sweeper recovers it again only after its next loss.
  const beat = async (): Promise<void> => {
    const now = columns();
    await sql`
      insert into instances (id, host, version, started_at, last_seen_at, running, logger)
      values (${instance.id}, ${instance.host}, ${instance.version}, ${startedAt}, now(), ${now.running}, ${now.logger}::jsonb)
      on conflict (id) do update set last_seen_at = excluded.last_seen_at, recovered_at = null,
        running = excluded.running, logger = excluded.logger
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
    async markStopped() {
      await stop();
      // A stopped instance executes no run.
      await db.updateTable('instances').set({ stopped_at: sql<Date>`now()`, running: 0 }).where('id', '=', instance.id).execute();
    },
  };
}
