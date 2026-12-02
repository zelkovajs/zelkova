import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { Caller, RunId, StepView, WaitId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import type { ManualClock } from '../logger/support/clock.js';
import { NonRetryableError, Workflow, dbosExecutor } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { grantCaller, newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

// `runs.steps` of SPECS.md, section "Router and runs", part "4. Behavior" (Steps of a run).

type Script = (input: { marker?: string }, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

const scriptedInput = z.object({ marker: z.string().optional() });

@Workflow({ name: 'stepped', description: 'Runs the script of the test.', input: scriptedInput, version: 1, permissions: ['reports:run'], answerPermissions: ['reports:approve'] })
class Stepped {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

/** The answer rule of an approver wait. The workflows of this file declare `reports:approve` in `answerPermissions`. */
const APPROVERS = { permission: 'reports:approve', excludeStarter: true } as const;

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  harness = await newHarness({ memory: { random: () => 0.5 }, workflows: [Stepped], roles: { approver: ['reports:approve'] }, ...options });
  // Alice starts the runs. Bob may answer the waits of APPROVERS. Carol is an administrator.
  harness.roles.set(harness.bob, { appRoles: ['approver'] });
  return harness;
}

async function submit(h: Harness): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), 'stepped', {})));
  return run.id;
}

async function status(h: Harness, id: RunId): Promise<RunStatus | undefined> {
  return (await h.runtime.records.read(id))?.status;
}

/** Waits in real time until the check is true. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Moves the manual clock forward in small parts until the run finishes. */
async function drive(h: Harness, clock: ManualClock, id: RunId): Promise<void> {
  for (let i = 0; i < 2_000; i += 1) {
    if (['succeeded', 'failed', 'cancelled'].includes((await status(h, id))!)) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
    clock.advance(250);
  }
  throw new Error('The run did not finish.');
}

function steps(h: Harness, caller: Caller, id: RunId): Promise<StepView[]> {
  return h.access.scope(() => h.runtime.runs.steps(caller, id));
}

async function rejection(promise: Promise<unknown>): Promise<ZelkovaError> {
  try {
    await promise;
  } catch (error) {
    return error as ZelkovaError;
  }
  throw new Error('The promise did not reject.');
}

describe('runs.steps', () => {
  it('shows a step that failed twice and then succeeded as one step with three attempts', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    let calls = 0;
    script = async (_input, ctx) => {
      await ctx.step('gather', async () => ({ rows: 3 }));
      return ctx.step('load', async () => {
        calls += 1;
        if (calls <= 2) throw new ZelkovaError('source_unavailable', 'The CRM is down.');
        return { loaded: true };
      });
    };
    const id = await submit(h);
    await drive(h, clock, id);

    const list = await steps(h, sessionCaller(h.alice), id);
    expect(list.map((step) => [step.name, step.status, step.attempts])).toEqual([
      ['gather', 'completed', 1],
      ['load', 'completed', 3],
    ]);
    const load = list[1]!;
    expect(load.result).toEqual({ loaded: true });
    expect(load).not.toHaveProperty('errorCode');
    // The step starts at the first attempt and ends at the last one, after two backoffs of 1s and 2s.
    expect(Date.parse(load.finishedAt!) - Date.parse(load.startedAt)).toBeGreaterThanOrEqual(3_000);
  });

  it('shows a step that waits for its next attempt as retrying, and a step that failed as failed', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    let calls = 0;
    script = async (_input, ctx) => {
      await ctx.step('load', async () => {
        calls += 1;
        if (calls === 1) throw new ZelkovaError('source_unavailable', 'The CRM is down.');
        return 'loaded';
      });
      return ctx.step('parse', async () => {
        throw new NonRetryableError('The file is not valid.');
      });
    };
    const id = await submit(h);
    // The first attempt failed, and the run sleeps for the backoff of 1s.
    await waitUntil(async () => (await steps(h, sessionCaller(h.alice), id)).length === 1);
    expect(await steps(h, sessionCaller(h.alice), id)).toEqual([
      { name: 'load', status: 'retrying', attempts: 1, startedAt: expect.any(String), finishedAt: null, errorCode: 'source_unavailable' },
    ]);

    await drive(h, clock, id);
    expect(await status(h, id)).toBe('failed');
    const list = await steps(h, sessionCaller(h.alice), id);
    expect(list.map((step) => [step.name, step.status, step.attempts, step.errorCode])).toEqual([
      ['load', 'completed', 2, undefined],
      ['parse', 'failed', 1, 'non_retryable'],
    ]);
    expect(list[1]!.finishedAt).toEqual(expect.any(String));
  });

  it('shows a retried error as failed when the run ended after it', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    script = async (_input, ctx) =>
      ctx.step('load', async () => {
        throw new ZelkovaError('source_unavailable', 'The CRM is down.');
      }, { retry: { attempts: 2 } });
    const id = await submit(h);
    await drive(h, clock, id);
    expect(await steps(h, sessionCaller(h.alice), id)).toEqual([
      expect.objectContaining({ name: 'load', status: 'failed', attempts: 2, errorCode: 'source_unavailable' }),
    ]);
  });

  it('leaves out the steps that the wrapper adds for its own records, also the steps of a wait', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      await ctx.step('draft', async () => 'draft');
      const approved = await ctx.waitForInput({ question: 'Approve the draft?', schema: z.boolean(), from: APPROVERS });
      return ctx.step('send', async () => ({ approved }));
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');
    const waitId = (await h.access.scope(() => h.runtime.runs.get(sessionCaller(h.alice), id))).wait!.id as WaitId;
    await h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.bob), id, { waitId, value: true }));
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    // The engine saved $start, the steps of the wait, a receive and $finish as well.
    const engineNames = h.memory!.saved(id)!.steps.map((step) => step.name);
    expect(engineNames).toEqual(expect.arrayContaining(['$start', '$wait:wait-1#open', '$wait:wait-1#read-1', '$wait:wait-1#close', '$finish']));
    const list = await steps(h, sessionCaller(h.alice), id);
    expect(list.map((step) => [step.name, step.status, step.result])).toEqual([
      ['draft', 'completed', 'draft'],
      ['send', 'completed', { approved: true }],
    ]);
  });

  it('gives the steps to the starter and an administrator in a session, and not_found to each other caller', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      await ctx.step('draft', async () => 'draft');
      return ctx.waitForInput({ question: 'Approve the draft?', schema: z.boolean(), from: APPROVERS });
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');

    expect((await steps(h, sessionCaller(h.alice), id)).map((step) => step.name)).toEqual(['draft']);
    expect((await steps(h, sessionCaller(h.carol), id)).map((step) => step.name)).toEqual(['draft']);
    // Bob may answer the wait, so he sees the run, but not its steps.
    expect((await h.access.scope(() => h.runtime.runs.get(sessionCaller(h.bob), id))).wait?.mayAnswer).toBe(true);
    const approver = await rejection(steps(h, sessionCaller(h.bob), id));
    expect(approver).toMatchObject({ code: 'not_found', details: { runId: id } });
    // An administrator without a session is a stranger to the run.
    expect((await rejection(steps(h, grantCaller(h.carol, []), id))).code).toBe('not_found');
    // A run that does not exist and a value that is not a run ID give the same error.
    expect((await rejection(steps(h, sessionCaller(h.alice), 'run_01JAAAAAAAAAAAAAAAAAAAAAAA' as RunId))).code).toBe('not_found');
    expect((await rejection(steps(h, sessionCaller(h.alice), 'nothing' as RunId))).code).toBe('not_found');
  });

  it('gives an empty list for a run that did not start', async () => {
    const h = await newHarness({ workflows: [Stepped], roles: { approver: ['reports:approve'] } });
    harness = h;
    const id = await submit(h);
    expect(await steps(h, sessionCaller(h.alice), id)).toEqual([]);
  });

  it('reads the steps of the DBOS executor through DBOS.listWorkflowSteps, with the times of DBOS', async () => {
    const dbos = new FakeDbos();
    const h = await start({ memory: undefined, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.step('draft', async () => ({ pages: 2 }));
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    const list = await steps(h, sessionCaller(h.alice), id);
    const times = dbos.system.times.get(`${id}/draft#1`)!;
    expect(list).toEqual([
      {
        name: 'draft',
        status: 'completed',
        attempts: 1,
        startedAt: new Date(times.startedAtEpochMs).toISOString(),
        finishedAt: new Date(times.completedAtEpochMs).toISOString(),
        result: { pages: 2 },
      },
    ]);
  });
});
