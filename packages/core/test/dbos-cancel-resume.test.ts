import { randomBytes } from 'node:crypto';

import { DBOS } from '@dbos-inc/dbos-sdk';
import { SystemDatabase } from '@dbos-inc/dbos-sdk/internal/system_database';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LOCAL_HOSTS } from '../src/server/settings.js';

// The trial of issue #222. Decision 0002 states the result. A DBOS workflow cancels
// itself, and `DBOS.resumeWorkflow` runs it again. The last two tests try the fallback,
// `DBOS.recv` and `DBOS.send`. The trial uses the real DBOS 5.7 class, not Zelkova's
// executor, on two databases:
//
// - PGlite through its socket server. DBOS runs there only with the three changes of
//   decision 0001: a pool of one connection, no LISTEN/NOTIFY, and a patch that skips
//   the background-jobs lock. This part always runs.
// - a real PostgreSQL server, with the DBOS defaults and no patch. This part runs only
//   when ZELKOVA_TEST_POSTGRES_URL names a server on this computer. Never give it a
//   cloud database. The test creates its own database there and drops it at the end.
//
//   ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     pnpm vitest run packages/core/test/dbos-cancel-resume.test.ts

const SERVER_URL = process.env['ZELKOVA_TEST_POSTGRES_URL'];
const QUEUE = 'trial-queue';

/** The number of times each step body ran, for each workflow ID. The bodies run in this process. */
const ran = new Map<string, Record<string, number>>();
function count(step: string): void {
  const id = DBOS.workflowID!;
  const counts = ran.get(id) ?? {};
  counts[step] = (counts[step] ?? 0) + 1;
  ran.set(id, counts);
}

/** How each execution of a workflow function ended, for each workflow ID. */
const ends = new Map<string, string[]>();
function ended(how: string): void {
  const id = DBOS.workflowID!;
  ends.set(id, [...(ends.get(id) ?? []), how]);
}

/**
 * The IDs of the workflows that may pass the wait. The set is outside DBOS, as a
 * Zelkova table would be. The workflow reads it in plain code, not in a step, so a
 * resumed run reads the new value and not a saved one.
 */
const approved = new Set<string>();

/** The workflow that a wait needs: a step, a self-cancel, and a step after the wait. */
async function waiter(input: string): Promise<string> {
  try {
    const before = await DBOS.runStep(async () => (count('before'), 'before'), { name: 'before' });
    if (!approved.has(DBOS.workflowID!)) await DBOS.cancelWorkflow(DBOS.workflowID!);
    const after = await DBOS.runStep(async () => (count('after'), 'after'), { name: 'after' });
    ended('returned');
    return `${input}:${before}+${after}`;
  } catch (error) {
    ended(`threw ${(error as Error).constructor.name}`);
    throw error;
  }
}

/** A workflow with one step. It shows that the queue has a free place. */
async function plain(input: string): Promise<string> {
  return DBOS.runStep(async () => (count('only'), `${input}:only`), { name: 'only' });
}

/** The fallback of decision 0002: the workflow waits in `DBOS.recv` for a message. */
async function receiver(input: string): Promise<string> {
  const before = await DBOS.runStep(
    async () => {
      count('before');
      // The input `gated` holds the step until the test opens the gate.
      if (input === 'gated') await gate;
      return 'before';
    },
    { name: 'before' },
  );
  const answer = await DBOS.recv<string>('answer', 60);
  const after = await DBOS.runStep(async () => (count('after'), 'after'), { name: 'after' });
  return `${input}:${before}+${answer}+${after}`;
}

/** Each `held` step body waits until the test opens the gate. */
let openGate: () => void = () => undefined;
let gate = new Promise<void>((resolve) => (openGate = resolve));
async function holder(input: string): Promise<string> {
  const held = await DBOS.runStep(
    async () => {
      count('held');
      await gate;
      return 'held';
    },
    { name: 'held' },
  );
  return `${input}:${held}`;
}

const waiterWorkflow = DBOS.registerWorkflow(waiter, { name: 'waiter' });
const plainWorkflow = DBOS.registerWorkflow(plain, { name: 'plain' });
const holderWorkflow = DBOS.registerWorkflow(holder, { name: 'holder' });
const receiverWorkflow = DBOS.registerWorkflow(receiver, { name: 'receiver' });

/** A database for one part of the trial. */
interface Target {
  name: string;
  run: boolean;
  /** Starts the database and gives the DBOS settings for it. */
  start(): Promise<{ url: string; settings: Record<string, unknown> }>;
  stop(): Promise<void>;
}

function pgliteTarget(): Target {
  let db: PGlite | undefined;
  let server: PGLiteSocketServer | undefined;
  const lock = Object.getOwnPropertyDescriptor(SystemDatabase.prototype, 'backgroundJobLock')!;
  return {
    name: 'PGlite',
    run: true,
    async start() {
      db = await PGlite.create();
      server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 100 });
      await server.start();
      // Not a supported setup. Decision 0001 states the reason for this patch.
      Object.defineProperty(SystemDatabase.prototype, 'backgroundJobLock', {
        ...lock,
        value: async (_job: string, callback: (renew: undefined) => Promise<unknown>) => callback(undefined),
      });
      return {
        url: `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`,
        settings: { systemDatabasePoolSize: 1, useListenNotify: false },
      };
    },
    async stop() {
      Object.defineProperty(SystemDatabase.prototype, 'backgroundJobLock', lock);
      await server?.stop();
      await db?.close();
    },
  };
}

function postgresTarget(): Target {
  let admin: pg.Client | undefined;
  let database: string | undefined;
  return {
    name: 'PostgreSQL',
    run: SERVER_URL !== undefined,
    async start() {
      const url = new URL(SERVER_URL!);
      if (!LOCAL_HOSTS.has(url.hostname)) {
        throw new Error(`ZELKOVA_TEST_POSTGRES_URL must name a server on this computer, not ${url.hostname}.`);
      }
      database = `zelkova_test_${randomBytes(6).toString('hex')}`;
      admin = new pg.Client({ connectionString: SERVER_URL });
      await admin.connect();
      await admin.query(`create database ${database}`);
      url.pathname = `/${database}`;
      return { url: url.toString(), settings: {} };
    },
    async stop() {
      if (admin === undefined) return;
      if (database !== undefined) await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
    },
  };
}

async function status(id: string): Promise<string | undefined> {
  return (await DBOS.getWorkflowStatus(id))?.status;
}

async function steps(id: string): Promise<string[]> {
  return ((await DBOS.listWorkflowSteps(id)) ?? []).map((step) => step.name);
}

/** Waits `ms` milliseconds. A check that something does not happen waits this long. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.each([pgliteTarget(), postgresTarget()])('DBOS 5.7 cancel and resume on $name', (target) => {
  // The IDs differ for each database, because `ran` and `ends` are shared.
  const id = (name: string): string => `${target.name}-${name}`;

  beforeAll(async () => {
    if (!target.run) return;
    const { url, settings } = await target.start();
    DBOS.setConfig({ name: 'trial-0002', systemDatabaseUrl: url, applicationVersion: 'trial-v1', logLevel: 'warn', ...settings });
    await DBOS.launch();
    // One place in the queue, in this process and in all processes.
    await DBOS.registerQueue(QUEUE, { workerConcurrency: 1, globalConcurrency: 1 });
  }, 60_000);

  afterAll(async () => {
    if (!target.run) return;
    openGate();
    await DBOS.shutdown({ workflowCompletionTimeoutMS: 5_000 });
    await target.stop();
  }, 60_000);

  it.runIf(target.run)('check 1: a workflow cancels itself, stops cleanly and holds no place in its queue', async () => {
    const handle = await DBOS.startWorkflow(waiterWorkflow, { workflowID: id('wait'), queueName: QUEUE })('input');
    await expect(handle.getResult()).rejects.toThrow(`Awaited ${id('wait')} was cancelled`);
    // The cancel clears the owner of the workflow. So DBOS cannot save the cancel as a
    // step, and the cancel call itself throws. The execution then ends.
    await expect.poll(() => ends.get(id('wait')), { timeout: 10_000 }).toEqual(['threw DBOSWorkflowConflictError']);

    expect(await status(id('wait'))).toBe('CANCELLED');
    expect(await steps(id('wait'))).toEqual(['before']);
    expect(ran.get(id('wait'))).toEqual({ before: 1 });
    expect((await DBOS.listQueuedWorkflows({ queueName: QUEUE })).map((w) => w.workflowID)).toEqual([]);

    // The queue has one place. A second workflow gets it and ends.
    const next = await DBOS.startWorkflow(plainWorkflow, { workflowID: id('next'), queueName: QUEUE })('next');
    expect(await next.getResult()).toBe('next:only');
    expect(await status(id('wait'))).toBe('CANCELLED');
  }, 60_000);

  it.runIf(target.run)('check 2a: without the guard, the resumed workflow cancels itself again', async () => {
    const handle = await DBOS.resumeWorkflow<string>(id('wait'));
    await expect(handle.getResult()).rejects.toThrow(`Awaited ${id('wait')} was cancelled`);
    await expect.poll(() => ends.get(id('wait'))?.length, { timeout: 10_000 }).toBe(2);

    expect(await status(id('wait'))).toBe('CANCELLED');
    // The saved step did not run again. The cancel ran again, because DBOS did not save it.
    expect(ran.get(id('wait'))).toEqual({ before: 1 });
    expect(await steps(id('wait'))).toEqual(['before']);
  }, 60_000);

  it.runIf(target.run)('check 2: DBOS.resumeWorkflow runs the cancelled workflow again from its saved steps', async () => {
    approved.add(id('wait'));
    const handle = await DBOS.resumeWorkflow<string>(id('wait'));
    expect(await handle.getResult()).toBe('input:before+after');

    expect(await status(id('wait'))).toBe('SUCCESS');
    // The workflow stays in its queue.
    expect((await DBOS.getWorkflowStatus(id('wait')))?.queueName).toBe(QUEUE);
    // `before` did not run again. Only `after` ran.
    expect(ran.get(id('wait'))).toEqual({ before: 1, after: 1 });
    expect(await steps(id('wait'))).toEqual(['before', 'after']);
    expect(ends.get(id('wait'))).toEqual(['threw DBOSWorkflowConflictError', 'threw DBOSWorkflowConflictError', 'returned']);
  }, 60_000);

  it.runIf(target.run)('check 3a: DBOS.resumeWorkflow on a workflow that ended changes nothing', async () => {
    const handle = await DBOS.resumeWorkflow<string>(id('wait'));
    expect(await handle.getResult()).toBe('input:before+after');
    await pause(2_000);

    expect(await status(id('wait'))).toBe('SUCCESS');
    expect(ran.get(id('wait'))).toEqual({ before: 1, after: 1 });
    expect(await steps(id('wait'))).toEqual(['before', 'after']);
    expect(ends.get(id('wait'))).toHaveLength(3);
  }, 60_000);

  it.runIf(target.run)('check 3b: DBOS.resumeWorkflow on a running workflow starts a second execution', async () => {
    gate = new Promise<void>((resolve) => (openGate = resolve));
    const handle = await DBOS.startWorkflow(holderWorkflow, { workflowID: id('hold'), queueName: QUEUE })('hold');
    await expect.poll(() => ran.get(id('hold'))?.['held'], { timeout: 20_000 }).toBe(1);
    expect(await status(id('hold'))).toBe('PENDING');

    // The resume does not do nothing. It puts the running workflow back in its queue.
    await DBOS.resumeWorkflow(id('hold'));
    expect(await status(id('hold'))).toBe('ENQUEUED');
    await pause(2_000);
    // The first execution still holds the one place in this process, so nothing else starts yet.
    expect(ran.get(id('hold'))).toEqual({ held: 1 });

    // The first execution ends its step, but it no longer owns the workflow, so DBOS
    // does not save the result. A second execution runs the step body again.
    openGate();
    expect(await handle.getResult()).toBe('hold:held');
    await expect.poll(() => ran.get(id('hold'))?.['held'], { timeout: 20_000 }).toBe(2);
    expect(await status(id('hold'))).toBe('SUCCESS');
    expect(await steps(id('hold'))).toEqual(['held']);
  }, 60_000);

  it.runIf(target.run)('fallback: a workflow in DBOS.recv holds its place in the queue until DBOS.send', async () => {
    const handle = await DBOS.startWorkflow(receiverWorkflow, { workflowID: id('recv'), queueName: QUEUE })('input');
    await expect.poll(() => ran.get(id('recv'))?.['before'], { timeout: 20_000 }).toBe(1);
    await pause(1_000);
    // `DBOS.recv` saves its timeout as the step `DBOS.sleep`.
    expect(await steps(id('recv'))).toEqual(['before', 'DBOS.sleep']);
    expect(await status(id('recv'))).toBe('PENDING');

    const blocked = await DBOS.startWorkflow(plainWorkflow, { workflowID: id('blocked'), queueName: QUEUE })('blocked');
    await pause(2_000);
    expect(await status(id('blocked'))).toBe('ENQUEUED');

    await DBOS.send(id('recv'), 'yes', 'answer');
    expect(await handle.getResult()).toBe('input:before+yes+after');
    expect(await blocked.getResult()).toBe('blocked:only');
    expect(ran.get(id('recv'))).toEqual({ before: 1, after: 1 });
  }, 60_000);

  it.runIf(target.run)('fallback: a message sent before DBOS.recv waits for it, and a cancel ends DBOS.recv', async () => {
    // The message arrives before the workflow calls `DBOS.recv`. `DBOS.recv` then returns it at once.
    gate = new Promise<void>((resolve) => (openGate = resolve));
    const early = await DBOS.startWorkflow(receiverWorkflow, { workflowID: id('early'), queueName: QUEUE })('gated');
    await expect.poll(() => ran.get(id('early'))?.['before'], { timeout: 20_000 }).toBe(1);
    await DBOS.send(id('early'), 'yes', 'answer');
    openGate();
    expect(await early.getResult()).toBe('gated:before+yes+after');

    // A cancel during `DBOS.recv` ends the workflow, and the step after the wait does not run.
    const handle = await DBOS.startWorkflow(receiverWorkflow, { workflowID: id('stop'), queueName: QUEUE })('input');
    await expect.poll(() => ran.get(id('stop'))?.['before'], { timeout: 20_000 }).toBe(1);
    await pause(1_000);
    await DBOS.cancelWorkflow(id('stop'));
    await expect(handle.getResult()).rejects.toThrow(`Awaited ${id('stop')} was cancelled`);
    await DBOS.send(id('stop'), 'late', 'answer');
    await pause(2_000);
    expect(await status(id('stop'))).toBe('CANCELLED');
    expect(ran.get(id('stop'))).toEqual({ before: 1 });
  }, 60_000);
});
