import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId, WaitId } from '../../src/contracts/index.js';
import { moduleContributions } from '../../src/bootstrap.js';
import { UPGRADE_REASON, Workflow, cancelOutdatedRuns, dbosRuntimeContribution, memoryExecutor } from '../../src/runtime/index.js';
import type { Executor, MemoryExecutor, RunStatus, UpgradeWorkflow, WorkflowContext } from '../../src/runtime/index.js';
import { rejection } from '../access/support/fakes.js';
import { FakeDbos } from './support/fake-dbos.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

// The upgrade hook of SPECS.md, section "Router and runs", part "4. Behavior"
// (Upgrades), and its acceptance test 16, on one instance with the in-memory engine.

type Script = (input: { marker?: string }, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

const scriptedInput = z.object({ marker: z.string().optional() });

@Workflow({ name: 'changed', description: 'Gets version 2 in the new code.', input: scriptedInput, version: 1, permissions: ['reports:run'] })
class Changed {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

@Workflow({ name: 'kept', description: 'Keeps version 1 in the new code.', input: scriptedInput, version: 1, permissions: ['reports:run'] })
class Kept {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

@Workflow({ name: 'removed', description: 'The new code does not have it.', input: scriptedInput, version: 1, permissions: ['reports:run'] })
class Removed {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

/** The workflows of the new code: `changed` at version 2, and each other workflow of the harness as it is. */
const NEW_CODE: UpgradeWorkflow[] = [
  { name: 'changed', version: 2 },
  { name: 'kept', version: 1 },
  { name: 'monthly-sales-report', version: 2 },
  { name: 'crm-export', version: 1 },
];
const DAY_MS = 86_400_000;

let harness: Harness | undefined;
let memory: MemoryExecutor;
let engine: Executor;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

async function start(): Promise<Harness> {
  memory = memoryExecutor({ out: () => {}, random: () => 0.5 });
  harness = await newHarness({
    workflows: [Changed, Kept, Removed],
    executor: async (host) => {
      engine = await memory.factory(host);
      return engine;
    },
  });
  harness.roles.set(harness.alice, { appRoles: ['reporter'] });
  return harness;
}

async function submit(h: Harness, workflow: string, input: unknown = {}): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), workflow, input)));
  return run.id;
}

async function status(h: Harness, id: RunId): Promise<RunStatus | undefined> {
  return (await h.runtime.records.read(id))?.status;
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits until the run waits, and returns the ID of its open wait. */
async function waitingAt(h: Harness, id: RunId): Promise<WaitId> {
  await waitUntil(async () => (await status(h, id)) === 'waiting');
  const { rows } = await h.pg.query<{ id: WaitId }>(`select id from run_waits where run_id = $1 and status = 'open'`, [id]);
  return rows[0]!.id;
}

function answer(h: Harness, id: RunId, waitId: WaitId, value: unknown) {
  return h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.alice), id, { waitId, value }));
}

async function cancelInfo(h: Harness, id: RunId): Promise<{ status: string; cancel_reason: string | null }> {
  const { rows } = await h.pg.query<{ status: string; cancel_reason: string | null }>('select status, cancel_reason from runs where id = $1', [id]);
  return rows[0]!;
}

/** A script that waits for a boolean, and then returns `after`. */
const waitThenFinish: Script = async (_input, ctx) => {
  await ctx.waitForInput({ question: 'Go on?', schema: z.boolean() });
  return ctx.step('after', async () => 'after');
};

describe('the upgrade hook of the runtime', () => {
  it('acceptance 16: cancels the unfinished runs of version 1 with the reason upgrade, and keeps the runs of a kept version', async () => {
    const h = await start();
    script = waitThenFinish;
    const old = await submit(h, 'changed');
    const oldWait = await waitingAt(h, old);
    const gone = await submit(h, 'removed');
    await waitingAt(h, gone);
    const kept = await submit(h, 'kept');
    const keptWait = await waitingAt(h, kept);

    const cancelled = await cancelOutdatedRuns(h.store, {
      workflows: NEW_CODE,
      defaultRetentionMs: DAY_MS,
      cancelEngine: async (ids) => {
        for (const id of ids) await engine.cancel?.(id);
      },
      out: () => {},
    });

    expect([...cancelled].sort()).toEqual([old, gone].sort());
    expect(await cancelInfo(h, old)).toEqual({ status: 'cancelled', cancel_reason: UPGRADE_REASON });
    expect(await cancelInfo(h, gone)).toEqual({ status: 'cancelled', cancel_reason: UPGRADE_REASON });
    // The hook cancelled the open wait in the same transaction, so an answer gets conflict.
    const { rows } = await h.pg.query<{ status: string }>('select status from run_waits where id = $1', [oldWait]);
    expect(rows[0]!.status).toBe('cancelled');
    const late = await rejection(answer(h, old, oldWait, true));
    expect((late as ZelkovaError).code).toBe('conflict');

    // The run of the kept version continues after its answer.
    await answer(h, kept, keptWait, true);
    await waitUntil(async () => (await status(h, kept)) === 'succeeded');
    await waitUntil(() => memory.executing().length === 0);
    expect(await status(h, old)).toBe('cancelled');

    // A second hook finds no run to cancel.
    expect(await cancelOutdatedRuns(h.store, { workflows: NEW_CODE, defaultRetentionMs: DAY_MS, out: () => {} })).toEqual([]);
  });

  it('cancels a queued run, and gives it the retention of its workflow in the new code', async () => {
    const h = await start();
    // A queued run of version 1 that no engine took yet.
    script = waitThenFinish;
    const queued = await submit(h, 'changed');
    await waitingAt(h, queued);
    await h.pg.query(`update runs set status = 'queued' where id = $1`, [queued]);
    const before = Date.now();
    await cancelOutdatedRuns(h.store, {
      workflows: [{ name: 'changed', version: 2, retentionMs: 3 * DAY_MS }],
      defaultRetentionMs: DAY_MS,
      out: () => {},
    });
    const { rows } = await h.pg.query<{ status: string; purge_after: Date }>('select status, purge_after from runs where id = $1', [queued]);
    expect(rows[0]!.status).toBe('cancelled');
    expect(rows[0]!.purge_after.getTime()).toBeGreaterThanOrEqual(before + 3 * DAY_MS - 1_000);
    await engine.cancel?.(queued);
  });

  it('runs in the upgrade hook of the contribution that moduleContributions gives', async () => {
    const h = await start();
    script = waitThenFinish;
    const old = await submit(h, 'changed');
    await waitingAt(h, old);
    const runtime = moduleContributions({
      databaseUrl: null,
      upgrade: { workflows: NEW_CODE, defaultRetentionMs: DAY_MS },
      out: () => {},
    }).find((c) => c.module === 'runtime')!;
    await runtime.upgrade!(h.store);
    expect(await cancelInfo(h, old)).toEqual({ status: 'cancelled', cancel_reason: UPGRADE_REASON });
    await engine.cancel?.(old);

    // Without `upgrade`, the hook cancels no run.
    const other = await submit(h, 'removed');
    await waitingAt(h, other);
    await moduleContributions({ databaseUrl: null }).find((c) => c.module === 'runtime')!.upgrade!(h.store);
    expect(await status(h, other)).toBe('waiting');
  });

  it('cancels the DBOS workflows through a DBOS client after the DBOS migration', async () => {
    const h = await start();
    script = waitThenFinish;
    const old = await submit(h, 'changed');
    await waitingAt(h, old);
    const dbos = new FakeDbos();
    const contribution = dbosRuntimeContribution({
      databaseUrl: 'postgres://db/zelkova',
      dbos,
      upgrade: { workflows: NEW_CODE, defaultRetentionMs: DAY_MS },
      out: () => {},
    });
    await contribution.upgrade!(h.store);
    expect(dbos.migrated).toEqual(['postgres://db/zelkova']);
    expect(dbos.clientCancels).toEqual([{ url: 'postgres://db/zelkova', ids: [old] }]);
    expect(await cancelInfo(h, old)).toEqual({ status: 'cancelled', cancel_reason: UPGRADE_REASON });
    await engine.cancel?.(old);
  });

  it('keeps the cancel of the records when the engine call fails', async () => {
    const h = await start();
    script = waitThenFinish;
    const old = await submit(h, 'changed');
    await waitingAt(h, old);
    const lines: Record<string, unknown>[] = [];
    const cancelled = await cancelOutdatedRuns(h.store, {
      workflows: NEW_CODE,
      defaultRetentionMs: DAY_MS,
      cancelEngine: () => Promise.reject(new Error('DBOS is down')),
      out: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    });
    expect(cancelled).toEqual([old]);
    expect(await status(h, old)).toBe('cancelled');
    expect(lines.some((line) => line['level'] === 'warn')).toBe(true);
    await engine.cancel?.(old);
  });
});
