import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { putSecret } from '../support/secrets.js';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { AccountId, RequestId, RunId } from '../../src/contracts/index.js';
import type { AdminLogWriter, OpenSystemStore } from '../../src/store/index.js';

import { withLogScope } from '../../src/logger/index.js';
import type { NewLogEntry } from '../../src/logger/index.js';
import { manualClock } from './support/clock.js';
import { newLoggerHarness, settle } from './support/harness.js';
import type { LoggerHarness } from './support/harness.js';

const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;
const alice = 'acc_01JD3Q0000000000000000000B' as AccountId;
const run = 'run_01JD3Q0000000000000000000C' as RunId;
const request = 'req_01JD3Q0000000000000000000D' as RequestId;

async function countLogs(store: OpenSystemStore): Promise<number> {
  const { rows } = await sql<{ n: number }>`select count(*)::int as n from logs`.execute(store.db);
  return rows[0]?.n ?? 0;
}

async function readLogs(store: OpenSystemStore) {
  return store.db.selectFrom('logs').selectAll().orderBy('id').execute();
}

function step(index: number, extra: Partial<NewLogEntry> = {}): NewLogEntry {
  return { kind: 'step', name: `step-${index}`, outcome: 'ok', meta: { index }, ...extra };
}

/** The lines that are log entries, not operational messages. */
function entryLines(lines: string[]): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => 'kind' in line);
}

function errorLines(lines: string[]): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line['level'] === 'error');
}

describe('Logger', () => {
  let harness: LoggerHarness | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('acceptance 1: an admin change whose transaction rolls back leaves neither the change nor its admin entry', async () => {
    harness = await newLoggerHarness();
    const { store, logger } = harness;
    // The admin entry goes in, and a later statement of the same transaction fails.
    const failsAfterEntry: AdminLogWriter = {
      async writeInTx(tx, entry) {
        await logger.writeInTx(tx, entry);
        throw new Error('a later statement fails');
      },
    };
    store.attachLogger(failsAfterEntry);

    await expect(putSecret(harness, 'model.openai', 'model', 'sk-value', admin)).rejects.toThrow('a later statement fails');

    await expect(store.secrets.use('model.openai')).rejects.toMatchObject({ code: 'not_found' });
    expect(await countLogs(store)).toBe(0);
    await logger.flush();
    expect(entryLines(harness.lines)).toEqual([]);
  });

  it('acceptance 2: an admin change whose transaction commits keeps the change and its admin entry', async () => {
    harness = await newLoggerHarness();
    const { store, logger } = harness;

    await putSecret(harness, 'model.openai', 'model', 'sk-value', admin);

    expect(await store.secrets.use('model.openai')).toBe('sk-value');
    const rows = await readLogs(store);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      kind: 'admin',
      account_id: admin,
      outcome: 'ok',
      run_id: null,
      meta: { action: 'secret.put', secret: 'model.openai', secretKind: 'model', ref: 'vault/model.openai' },
      data_enc: null,
    });
    expect(row.id).toMatch(/^log_[0-9A-HJKMNP-TV-Z]{26}$/);
    const purgeAfter = new Date(row.purge_after!);
    const at = new Date(row.at);
    expect(purgeAfter.getUTCFullYear() - at.getUTCFullYear()).toBe(1);
    expect(purgeAfter.getUTCMonth()).toBe(at.getUTCMonth());

    // The entry goes to standard output after its transaction commits.
    await logger.flush();
    expect(entryLines(harness.lines)).toEqual([expect.objectContaining({ id: row.id, kind: 'admin', accountId: admin })]);
  });

  it('acceptance 3: write with kind admin stores no entry and prints an error', async () => {
    harness = await newLoggerHarness();
    const { store, logger } = harness;

    logger.write({ kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'role.assign' } });
    await logger.flush();

    expect(await countLogs(store)).toBe(0);
    expect(errorLines(harness.lines)).toEqual([expect.objectContaining({ module: 'logger', msg: expect.stringContaining('admin') })]);
    expect(entryLines(harness.lines)).toEqual([]);
  });

  it('acceptance 4: 500 entries written while the database is unreachable for 10 seconds all appear when it returns', async () => {
    const clock = manualClock();
    harness = await newLoggerHarness({ clock, settings: { stdout: false } });
    const { store, logger } = harness;
    harness.setDown(true);

    const started = performance.now();
    for (let i = 0; i < 500; i += 1) {
      expect(logger.write(step(i))).toBeUndefined();
    }
    const elapsed = performance.now() - started;
    // `write` does not wait for the database. 500 writes take far less than one retry.
    expect(elapsed).toBeLessThan(500);

    for (let second = 0; second < 10; second += 1) {
      clock.advance(1_000);
      await settle();
    }
    expect(await countLogs(store)).toBe(0);
    expect(logger.health().buffered).toBe(500);

    harness.setDown(false);
    for (let second = 0; second < 30; second += 1) {
      clock.advance(1_000);
      await settle();
    }
    await vi.waitFor(async () => expect(await countLogs(store)).toBe(500));
    expect(logger.health()).toEqual({ status: 'ok', buffered: 0, droppedLast5m: 0, lastWriteError: null });
    const names = (await readLogs(store)).map((row) => row.name);
    expect(names).toEqual(Array.from({ length: 500 }, (_, i) => `step-${i}`));
  });

  it('acceptance 5: a full buffer keeps the newest entries, counts the drops and reports degraded', async () => {
    const clock = manualClock();
    let droppedTotal = 0;
    const metrics = { logsDropped: (count: number) => (droppedTotal += count) };
    harness = await newLoggerHarness({ clock, settings: { bufferMax: 100, stdout: false }, metrics });
    const { store, logger } = harness;
    harness.setDown(true);

    for (let i = 0; i < 150; i += 1) logger.write(step(i));
    // The metric `zelkova.logs.dropped` receives each drop.
    expect(droppedTotal).toBe(50);

    expect(logger.health()).toEqual({ status: 'degraded', buffered: 100, droppedLast5m: 50, lastWriteError: null });
    // The warning goes out at most once a minute.
    const warnings = harness.lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line['level'] === 'warn');
    expect(warnings).toHaveLength(1);

    harness.setDown(false);
    await logger.flush();
    const names = (await readLogs(store)).map((row) => row.name);
    expect(names).toEqual(Array.from({ length: 100 }, (_, i) => `step-${i + 50}`));

    // The drops stay in the count for 5 minutes.
    expect(logger.health().status).toBe('degraded');
    clock.advance(5 * 60_000);
    expect(logger.health()).toEqual({ status: 'ok', buffered: 0, droppedLast5m: 0, lastWriteError: null });
  });

  it('core contracts acceptance 10: a failed write of the logs table shows on health until a later write succeeds', async () => {
    const clock = manualClock();
    harness = await newLoggerHarness({ clock, settings: { stdout: false } });
    const { pg, store, logger } = harness;
    // The `logs` table is unavailable.
    await pg.exec('alter table logs rename to logs_away');

    // A step completes. `write` does not throw, so the step and its run still succeed.
    expect(logger.write(step(1))).toBeUndefined();
    await expect(logger.flush()).rejects.toThrow();

    expect(logger.health()).toEqual({
      status: 'degraded',
      buffered: 1,
      droppedLast5m: 0,
      lastWriteError: { at: '2026-11-26T00:00:00.000Z', error: '42P01' },
    });

    // The table comes back. The next batch insert succeeds and clears the failure.
    await pg.exec('alter table logs_away rename to logs');
    clock.advance(1_000);
    await logger.flush();
    expect(await countLogs(store)).toBe(1);
    expect(logger.health()).toEqual({ status: 'ok', buffered: 0, droppedLast5m: 0, lastWriteError: null });
  });

  it('acceptance 6: a normal shutdown writes the buffered entries', async () => {
    harness = await newLoggerHarness({ settings: { flushInterval: '1h' } });
    const { store, logger } = harness;

    for (let i = 0; i < 3; i += 1) logger.write(step(i));
    expect(await countLogs(store)).toBe(0);

    await logger.close();
    expect(await countLogs(store)).toBe(3);

    // The logger drops each write after close, and prints no line for it.
    const printed = entryLines(harness.lines).length;
    logger.write(step(4));
    expect(entryLines(harness.lines)).toHaveLength(printed);
    expect(logger.health().droppedLast5m).toBe(1);
  });

  it('stops the shutdown flush after logs.shutdownFlush, and reports the lost entries', async () => {
    harness = await newLoggerHarness({ settings: { flushInterval: '1h', shutdownFlush: '100ms' } });
    const { logger } = harness;
    harness.setDown(true);
    logger.write(step(1));

    const started = performance.now();
    await logger.close();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(errorLines(harness.lines)).toEqual([expect.objectContaining({ lost: 1 })]);
  });

  it('acceptance 10: an entry with 70 KiB of data stores 64 KiB and sets meta.truncated', async () => {
    harness = await newLoggerHarness();
    const { store, logger } = harness;

    logger.write(step(1, { runId: run, data: { rows: 'x'.repeat(70 * 1024) } }));
    await logger.flush();

    const [row] = await readLogs(store);
    expect(row?.meta).toEqual({ index: 1, truncated: true });
    const data = await store.crypto.decrypt(row!.data_enc!, { table: 'logs', column: 'data_enc', rowId: row!.id });
    expect(Buffer.byteLength(JSON.stringify(data), 'utf8')).toBe(64 * 1024);
    expect(typeof data).toBe('string');
    expect(data as string).toMatch(/^\{"rows":"xxx/);
  });

  it('stores no data, and sets meta.truncated, when even an empty string does not fit logs.maxDataBytes', async () => {
    harness = await newLoggerHarness({ settings: { maxDataBytes: 1, stdout: false } });
    const { store, logger } = harness;

    logger.write(step(1, { data: 'more than one byte' }));
    await logger.flush();

    const [row] = await readLogs(store);
    expect(row?.data_enc).toBeNull();
    expect(row?.meta).toEqual({ index: 1, truncated: true });
  });

  it('keeps a meta key named __proto__ as a plain key', async () => {
    harness = await newLoggerHarness({ settings: { stdout: false } });
    const { store, logger } = harness;

    logger.write({ kind: 'step', outcome: 'ok', meta: JSON.parse('{"__proto__":"x","a":1}') as Record<string, string> });
    await logger.flush();

    const [row] = await readLogs(store);
    expect(row?.meta).toEqual(JSON.parse('{"__proto__":"x","a":1}'));
  });

  it('stores small data as it is, encrypted for its own row', async () => {
    harness = await newLoggerHarness();
    const { store, logger } = harness;

    logger.write(step(1, { runId: run, data: { customer: 'ACME' } }));
    await logger.flush();

    const [row] = await readLogs(store);
    expect(row?.meta).toEqual({ index: 1 });
    expect(row?.purge_after).toBeNull();
    expect(row!.data_enc!.includes(Buffer.from('ACME'))).toBe(false);
    const context = { table: 'logs', column: 'data_enc', rowId: row!.id };
    expect(await store.crypto.decrypt(row!.data_enc!, context)).toEqual({ customer: 'ACME' });
    await expect(store.crypto.decrypt(row!.data_enc!, { ...context, rowId: 'log_other' })).rejects.toMatchObject({ code: 'internal' });
  });

  it('acceptance 11: the standard output line of an entry has no data', async () => {
    harness = await newLoggerHarness();
    const { store, logger } = harness;

    logger.write(step(1, { runId: run, data: { customer: 'ACME' } }));
    await store.transaction((tx) => logger.writeInTx(tx, { kind: 'admin', accountId: admin, outcome: 'ok', data: { customer: 'ACME' } }));
    await logger.flush();

    const lines = entryLines(harness.lines);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toHaveProperty('data');
      expect(line).toMatchObject({ id: expect.stringMatching(/^log_/), at: expect.any(String) });
    }
    expect(harness.lines.join('\n')).not.toContain('ACME');
  });

  it('prints no entry lines when logs.stdout is off', async () => {
    harness = await newLoggerHarness({ settings: { stdout: false } });
    const { store, logger } = harness;

    logger.write(step(1));
    await putSecret(harness, 'model.openai', 'model', 'sk-value', admin);
    await logger.flush();

    expect(await countLogs(store)).toBe(2);
    expect(harness.lines).toEqual([]);
  });

  it('fills requestId, runId and accountId from the current scope when the entry leaves them out', async () => {
    harness = await newLoggerHarness({ settings: { stdout: false } });
    const { store, logger } = harness;
    const other = 'run_01JD3Q0000000000000000000E' as RunId;

    withLogScope({ requestId: request, accountId: alice }, () => {
      withLogScope({ runId: run, workflow: 'monthly-sales-report' }, () => {
        logger.write(step(1));
        logger.write(step(2, { runId: other }));
        logger.write(step(4, { runId: other, workflow: 'invoice-reminder' }));
      });
    });
    logger.write(step(3));
    await logger.flush();

    // The workflow of the scope goes only to an entry of the run of the scope.
    const rows = await readLogs(store);
    expect(rows.map((row) => [row.request_id, row.run_id, row.workflow, row.account_id])).toEqual([
      [request, run, 'monthly-sales-report', alice],
      [request, other, null, alice],
      [request, other, 'invoice-reminder', alice],
      [null, null, null, null],
    ]);
  });

  it('gives a best-effort entry without a run the purge time of logs.retention', async () => {
    const clock = manualClock(new Date('2026-11-26T00:00:00.000Z'));
    harness = await newLoggerHarness({ clock, settings: { retention: '30d', stdout: false } });
    const { store, logger } = harness;

    logger.write({ kind: 'request', outcome: 'ok' });
    await logger.flush();

    const [row] = await readLogs(store);
    expect(new Date(row!.at).toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(new Date(row!.purge_after!).toISOString()).toBe('2026-12-26T00:00:00.000Z');
  });

  it('inserts a batch as soon as the buffer holds logs.batchSize entries', async () => {
    const clock = manualClock();
    harness = await newLoggerHarness({ clock, settings: { batchSize: 5, stdout: false } });
    const { store, logger } = harness;

    for (let i = 0; i < 4; i += 1) logger.write(step(i));
    await settle();
    expect(await countLogs(store)).toBe(0);

    logger.write(step(4));
    await vi.waitFor(async () => expect(await countLogs(store)).toBe(5));

    logger.write(step(5));
    await settle();
    expect(await countLogs(store)).toBe(5);
    clock.advance(1_000);
    await vi.waitFor(async () => expect(await countLogs(store)).toBe(6));
  });

  describe('a malformed entry', () => {
    let shared: LoggerHarness;
    beforeAll(async () => {
      shared = await newLoggerHarness();
    });
    afterAll(async () => {
      await shared.close();
    });

    const malformed: [string, NewLogEntry][] = [
      ['an unknown kind', { kind: 'nope' as NewLogEntry['kind'], outcome: 'ok' }],
      ['an unknown outcome', { kind: 'step', outcome: 'maybe' as NewLogEntry['outcome'] }],
      ['a bad run ID', { kind: 'step', outcome: 'ok', runId: 'acc_01JD3Q0000000000000000000C' as RunId }],
      ['an unknown error code', { kind: 'step', outcome: 'error', errorCode: 'oops' as NewLogEntry['errorCode'] }],
      ['a negative duration', { kind: 'step', outcome: 'ok', durationMs: -1 }],
      ['21 meta keys', { kind: 'step', outcome: 'ok', meta: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])) }],
      ['a meta string of 257 characters', { kind: 'step', outcome: 'ok', meta: { long: 'x'.repeat(257) } }],
      ['a meta object value', { kind: 'step', outcome: 'ok', meta: { nested: {} as unknown as string } }],
      ['data with no JSON form', { kind: 'step', outcome: 'ok', data: 10n }],
    ];

    it.each(malformed)('with %s makes writeInTx throw internal and roll back', async (_, entry) => {
      const { store, logger } = shared;
      const failure = await store.transaction((tx) => logger.writeInTx(tx, entry)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ZelkovaError);
      expect(failure).toMatchObject({ code: 'internal' });
      expect(await countLogs(store)).toBe(0);
    });

    it.each(malformed)('with %s makes write drop it and print an error', async (_, entry) => {
      const { store, logger } = shared;
      shared.lines.length = 0;
      expect(() => logger.write(entry)).not.toThrow();
      await logger.flush();
      expect(await countLogs(store)).toBe(0);
      expect(errorLines(shared.lines)).toHaveLength(1);
    });
  });

  it('accepts 20 meta keys and meta strings of 256 characters', async () => {
    harness = await newLoggerHarness({ settings: { stdout: false } });
    const { store, logger } = harness;
    const meta = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'x'.repeat(256)]));
    await store.transaction((tx) => logger.writeInTx(tx, { kind: 'step', outcome: 'ok', meta }));
    expect(await countLogs(store)).toBe(1);
  });
});
