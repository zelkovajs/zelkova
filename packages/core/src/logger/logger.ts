import { sql } from 'kysely';
import type { Insertable } from 'kysely';

import { ZelkovaError, createIdGenerator, noMetrics, standardOutput, systemClock, writeLine } from '../contracts/index.js';
import type { Caller, Clock, IdGenerator, LogEntry, LogPage, Metrics, OutputLine, RunId, Timer, Timestamp } from '../contracts/index.js';
import type { EncContext, StoreContribution, SystemStore, Transaction } from '../store/index.js';

import { prepareEntry } from './entry.js';
import type { NewLogEntry, PreparedEntry } from './entry.js';
import { loggerContribution } from './migrations.js';
import type { LogsTable } from './migrations.js';
import { queryLogs } from './query.js';
import type { LogFilter, LogReader } from './query.js';
import { currentLogScope } from './scope.js';
import type { LogScope } from './scope.js';
import { resolveLogSettings } from './settings.js';
import type { LogSettingsInput } from './settings.js';

/** The logger of SPECS.md, section "Logger". */
export interface Logger {
  /** Best effort. Never throws and never waits for the database. Refuses kind 'admin'. */
  write(entry: NewLogEntry): void;
  /** Inside the caller's transaction. Required for kind 'admin'; allowed for any kind. */
  writeInTx(tx: Transaction, entry: NewLogEntry): Promise<void>;
  /**
   * Called by the runtime in the transaction that finishes a run: sets when that run's entries are deleted.
   * A second call for the same run replaces the time.
   */
  expireRun(tx: Transaction, runId: RunId, purgeAfter: Timestamp): Promise<void>;
  /**
   * Run logs for the starter or an administrator; all logs for zelkova:logs in a session.
   * @throws {ZelkovaError} `internal` before `attachReader`.
   */
  query(actor: Caller, filter: LogFilter): Promise<LogPage>;
  /**
   * Gives the query access management and the starters of the runs. The logger starts
   * before those modules, so the application calls this method after it starts them.
   * The spec does not name this method, so it is an addition.
   */
  attachReader(reader: LogReader): void;
  /** Writes everything buffered; used at shutdown and in tests. */
  flush(): Promise<void>;
  health(): LoggerHealth;
  store: StoreContribution;
}

export interface LoggerHealth {
  status: 'ok' | 'degraded';
  buffered: number;
  droppedLast5m: number;
  /** The last failed batch insert. A later batch insert that succeeds sets it back to `null`. */
  lastWriteError: LoggerWriteError | null;
}

/** A failed batch insert of best-effort entries. */
export interface LoggerWriteError {
  /** The time of the failure, from the clock of the logger. */
  at: Timestamp;
  /** The error code or the error name. The message can hold organization data, so health omits it. */
  error: string;
}

/** A logger that `createLogger` started. */
export interface RunningLogger extends Logger {
  /**
   * Stops the background loop. Flushes the buffer for up to `logs.shutdownFlush`, and
   * then reports each entry that it did not write. The logger drops each later `write`.
   */
  close(): Promise<void>;
}

export interface LoggerOptions {
  /** The system store. The logger uses its database and its encryption. */
  store: Pick<SystemStore, 'db' | 'crypto'>;
  /** The `logs` section of the configuration. */
  settings?: LogSettingsInput;
  clock?: Clock;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
  /** Makes the entry IDs. The default takes the ULID time from the clock. */
  ids?: IdGenerator;
  /** The scope IDs for an entry that leaves them out. The default reads `withLogScope`. */
  scope?: () => LogScope | undefined;
  /** Receives the count of each drop from a full buffer. The default records nothing. */
  metrics?: Pick<Metrics, 'logsDropped'>;
}

const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const DROP_WINDOW_MS = 5 * 60_000;
const DROP_WARNING_INTERVAL_MS = 60_000;

const ENCRYPTION_FAILED: unique symbol = Symbol('encryption failed');

/** One entry in the buffer. `data` is the encryption of the entry's data, or `null` without data. */
interface BufferedEntry {
  row: Omit<Insertable<LogsTable>, 'data_enc'>;
  data: Promise<Buffer | null | typeof ENCRYPTION_FAILED>;
}

/** An entry of `writeInTx` that waits for its transaction before it goes to standard output. */
interface PendingLine {
  xid: string;
  line: string;
}

function dataContext(id: string): EncContext {
  return { table: 'logs', column: 'data_enc', rowId: id };
}

/** The standard output line of an entry: the entry without `data`, as one JSON line. */
export function entryLine(entry: LogEntry): string {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the line must not hold `data`.
  const { data, ...rest } = entry;
  return JSON.stringify(rest);
}

function toRow(prepared: PreparedEntry): Omit<Insertable<LogsTable>, 'data_enc'> {
  const { entry } = prepared;
  return {
    id: entry.id,
    at: new Date(entry.at),
    kind: entry.kind,
    request_id: entry.requestId ?? null,
    run_id: entry.runId ?? null,
    workflow: entry.workflow ?? null,
    account_id: entry.accountId ?? null,
    name: entry.name ?? null,
    outcome: entry.outcome,
    error_code: entry.errorCode ?? null,
    duration_ms: entry.durationMs ?? null,
    usage: entry.usage === undefined ? null : JSON.stringify(entry.usage),
    meta: entry.meta === undefined ? null : JSON.stringify(entry.meta),
    purge_after: prepared.purgeAfter,
  };
}

/**
 * Creates the logger and starts its background loop. Give the logger to the store with
 * `attachLogger`, and call `close` at shutdown.
 */
export function createLogger(options: LoggerOptions): RunningLogger {
  const settings = resolveLogSettings(options.settings);
  const clock = options.clock ?? systemClock;
  const out = options.out ?? standardOutput;
  const ids = options.ids ?? createIdGenerator(clock);
  const scope = options.scope ?? currentLogScope;
  const metrics = options.metrics ?? noMetrics;
  const { db, crypto } = options.store;

  let buffer: BufferedEntry[] = [];
  let inflight = 0;
  let pendingLines: PendingLine[] = [];
  let timer: Timer | null = null;
  let backingOff = false;
  let failures = 0;
  let cycle: Promise<void> | null = null;
  let closed = false;
  const drops: { at: number; count: number }[] = [];
  let droppedSinceWarning = 0;
  let lastWarningAt = Number.NEGATIVE_INFINITY;
  let linesLostSinceWarning = 0;
  let lastLineWarningAt = Number.NEGATIVE_INFINITY;
  let lastWriteError: LoggerWriteError | null = null;
  let reader: LogReader | null = null;

  // Each batch insert and each check of the pending lines runs alone, in order.
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = chain.then(fn);
    chain = result.catch(() => {});
    return result;
  };

  const prepare = (entry: NewLogEntry): PreparedEntry =>
    prepareEntry(entry, {
      ids,
      now: clock.now(),
      scope: scope(),
      maxDataBytes: settings.maxDataBytes,
      retentionMs: settings.retentionMs,
    });

  const backoffMs = (attempt: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, attempt - 1));

  const recordDrop = (count: number): void => {
    if (count <= 0) return;
    metrics.logsDropped(count);
    const now = clock.now().getTime();
    drops.push({ at: now, count });
    droppedSinceWarning += count;
    if (now - lastWarningAt >= DROP_WARNING_INTERVAL_MS) {
      writeLine(out, 'logger', 'warn', 'The log buffer is full. The logger dropped the oldest entries.', {
        dropped: droppedSinceWarning,
        bufferMax: settings.bufferMax,
      });
      lastWarningAt = now;
      droppedSinceWarning = 0;
    }
  };

  /** Warns at most once a minute that a standard output line of `writeInTx` is lost. */
  const warnLostLine = (): void => {
    const now = clock.now().getTime();
    linesLostSinceWarning += 1;
    if (now - lastLineWarningAt < DROP_WARNING_INTERVAL_MS) return;
    writeLine(out, 'logger', 'warn', 'Too many writeInTx lines wait for their transactions. The logger did not print the oldest lines.', {
      lost: linesLostSinceWarning,
    });
    lastLineWarningAt = now;
    linesLostSinceWarning = 0;
  };

  /** Drops the oldest entries until the buffer and the batch in flight hold `bufferMax` entries or fewer. */
  const dropOverflow = (room: number): void => {
    let dropped = 0;
    while (buffer.length > 0 && buffer.length + inflight + room > settings.bufferMax) {
      buffer.shift();
      dropped += 1;
    }
    recordDrop(dropped);
  };

  const setTimer = (ms: number): void => {
    timer?.cancel();
    timer = clock.setTimeout(() => {
      timer = null;
      backingOff = false;
      startCycle();
    }, ms);
  };

  /** Starts the flush timer, unless a timer or a backoff already waits. */
  const ensureTimer = (): void => {
    if (closed || timer !== null || cycle !== null) return;
    setTimer(settings.flushIntervalMs);
  };

  /**
   * Inserts the oldest batch in one multi-row statement. If the insert fails, the batch
   * goes back to the front of the buffer and the function throws.
   */
  const insertBatch = (): Promise<void> =>
    exclusive(async () => {
      const batch = buffer.splice(0, settings.batchSize);
      if (batch.length === 0) return;
      inflight += batch.length;
      let kept: BufferedEntry[] = batch;
      try {
        const encrypted = await Promise.all(batch.map((item) => item.data));
        const rows: Insertable<LogsTable>[] = [];
        kept = [];
        batch.forEach((item, index) => {
          const dataEnc = encrypted[index];
          if (dataEnc === ENCRYPTION_FAILED) {
            writeLine(out, 'logger', 'error', 'The logger dropped an entry because its data did not encrypt.', { id: item.row.id });
            return;
          }
          kept.push(item);
          rows.push({ ...item.row, data_enc: dataEnc ?? null });
        });
        if (rows.length > 0) {
          await db.insertInto('logs').values(rows).execute();
          lastWriteError = null;
        }
        inflight -= batch.length;
      } catch (error) {
        inflight -= batch.length;
        lastWriteError = { at: clock.now().toISOString(), error: errorName(error) };
        buffer = [...kept, ...buffer];
        dropOverflow(0);
        throw error;
      }
    });

  /** Prints each pending line whose transaction committed, and forgets each line whose transaction rolled back. */
  const resolvePendingLines = (): Promise<void> =>
    exclusive(async () => {
      if (pendingLines.length === 0) return;
      const pending = pendingLines;
      const xids = [...new Set(pending.map((line) => line.xid))];
      const { rows } = await sql<{ xid: string; status: string | null }>`
        select x as xid, txid_status(x::bigint) as status
        from (values ${sql.join(xids.map((xid) => sql`(${xid})`))}) as t(x)`.execute(db);
      const status = new Map(rows.map((row) => [row.xid, row.status]));
      const waiting: PendingLine[] = [];
      for (const line of pending) {
        const state = status.get(line.xid);
        if (state === 'committed') out(line.line);
        else if (state === 'in progress') waiting.push(line);
      }
      // `writeInTx` can add lines while the query runs. Keep them.
      pendingLines = [...waiting, ...pendingLines.slice(pending.length)];
    });

  const runCycle = async (): Promise<void> => {
    try {
      while (buffer.length > 0) await insertBatch();
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures === 1) {
        writeLine(out, 'logger', 'warn', 'The logger cannot write its entries. It tries again with backoff.', {
          buffered: buffer.length + inflight,
          error: errorName(error),
        });
      }
      if (!closed) {
        backingOff = true;
        setTimer(backoffMs(failures));
      }
      return;
    }
    try {
      await resolvePendingLines();
    } catch {
      // The next cycle checks the lines again.
    }
  };

  const startCycle = (): void => {
    if (cycle !== null || closed) return;
    cycle = runCycle().finally(() => {
      cycle = null;
      if (closed || backingOff) return;
      if (buffer.length >= settings.batchSize) startCycle();
      else if (buffer.length > 0 || pendingLines.length > 0) ensureTimer();
    });
  };

  const report = (error: unknown): void => {
    writeLine(out, 'logger', 'error', 'The logger dropped an entry.', {
      reason: error instanceof ZelkovaError ? error.message : 'The entry failed its checks.',
    });
  };

  return {
    store: loggerContribution,

    write(input) {
      try {
        if (input?.kind === 'admin') {
          writeLine(out, 'logger', 'error', 'The logger dropped an admin entry. Write an admin entry with writeInTx, in the transaction of the change.', {
            name: typeof input.name === 'string' ? input.name : undefined,
          });
          return;
        }
        const prepared = prepare(input);
        if (closed) {
          recordDrop(1);
          return;
        }
        dropOverflow(1);
        // The batch in flight can hold all the room. Then the new entry is the one to drop.
        if (buffer.length + inflight >= settings.bufferMax) {
          recordDrop(1);
          return;
        }
        if (settings.stdout) out(entryLine(prepared.entry));
        const { entry } = prepared;
        const data =
          entry.data === undefined
            ? Promise.resolve(null)
            : crypto.encrypt(entry.data, dataContext(entry.id)).catch((): typeof ENCRYPTION_FAILED => ENCRYPTION_FAILED);
        buffer.push({ row: toRow(prepared), data });
        if (!backingOff && buffer.length >= settings.batchSize) {
          // Start the insert after `write` returns, so the caller does not wait for it.
          queueMicrotask(startCycle);
        } else {
          ensureTimer();
        }
      } catch (error) {
        report(error);
      }
    },

    async writeInTx(tx, input) {
      let prepared: PreparedEntry;
      try {
        prepared = prepare(input);
      } catch (error) {
        throw error instanceof ZelkovaError ? error : new ZelkovaError('internal', 'Malformed log entry.', undefined, { cause: error });
      }
      const { entry } = prepared;
      const dataEnc = entry.data === undefined ? null : await crypto.encrypt(entry.data, dataContext(entry.id));
      const inserted = await tx
        .insertInto('logs')
        .values({ ...toRow(prepared), data_enc: dataEnc })
        .returning(sql<string>`txid_current()::text`.as('xid'))
        .executeTakeFirstOrThrow();
      if (settings.stdout) {
        // The entry goes to standard output after its transaction commits. The loop asks
        // PostgreSQL for the state of the transaction.
        pendingLines.push({ xid: inserted.xid, line: entryLine(entry) });
        if (pendingLines.length > settings.bufferMax) {
          // The entry is in the database. Only its standard output line is lost.
          pendingLines.shift();
          warnLostLine();
        }
        ensureTimer();
      }
    },

    async expireRun(tx, runId, purgeAfter) {
      const at = new Date(purgeAfter);
      if (typeof runId !== 'string' || runId.length === 0 || Number.isNaN(at.getTime())) {
        throw new ZelkovaError('internal', 'expireRun needs a run ID and a valid purge time.');
      }
      await tx
        .insertInto('log_run_expiry')
        .values({ run_id: runId, purge_after: at })
        .onConflict((conflict) => conflict.column('run_id').doUpdateSet({ purge_after: at }))
        .execute();
    },

    async query(actor, filter) {
      if (reader === null) throw new ZelkovaError('internal', 'The logger has no reader. Call attachReader first.');
      return queryLogs({ db, crypto, reader }, actor, filter);
    },

    attachReader(next) {
      reader = next;
    },

    async flush() {
      if (cycle !== null) await cycle;
      while (buffer.length > 0) await insertBatch();
      await resolvePendingLines();
    },

    health() {
      const now = clock.now().getTime();
      while (drops.length > 0 && now - (drops[0]?.at ?? now) >= DROP_WINDOW_MS) drops.shift();
      const droppedLast5m = drops.reduce((sum, drop) => sum + drop.count, 0);
      const buffered = buffer.length + inflight;
      const degraded = buffered > settings.bufferMax / 2 || droppedLast5m > 0 || lastWriteError !== null;
      return { status: degraded ? 'degraded' : 'ok', buffered, droppedLast5m, lastWriteError };
    },

    async close() {
      if (closed) return;
      closed = true;
      timer?.cancel();
      timer = null;
      const deadline = clock.now().getTime() + settings.shutdownFlushMs;
      if (cycle !== null) await cycle;
      let attempt = 0;
      while (buffer.length > 0) {
        try {
          await insertBatch();
          attempt = 0;
        } catch {
          attempt += 1;
          const remaining = deadline - clock.now().getTime();
          if (remaining <= 0) break;
          await clock.sleep(Math.min(backoffMs(attempt), remaining));
        }
      }
      try {
        await resolvePendingLines();
      } catch {
        // The database is not reachable. The pending lines are lost with the process.
      }
      if (buffer.length > 0) {
        writeLine(out, 'logger', 'error', 'The logger stopped before it wrote all its entries.', { lost: buffer.length });
        recordDrop(buffer.length);
        buffer = [];
      }
    },
  };
}

/** The name of an error, for an output line. The message can hold organization data, so the line omits it. */
function errorName(error: unknown): string {
  if (error instanceof ZelkovaError) return error.code;
  if (error instanceof Error) return (error as { code?: unknown }).code !== undefined ? String((error as { code?: unknown }).code) : error.name;
  return typeof error;
}
