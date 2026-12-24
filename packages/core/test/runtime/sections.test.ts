import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { Caller, RunId, SectionView, WaitId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import { Workflow, dbosExecutor, runHooks } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { grantCaller, newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

// `ctx.section` and `runs.sections`: the named parts of a run.

type Script = (input: { marker?: string }, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

const scriptedInput = z.object({ marker: z.string().optional() });

@Workflow({ name: 'sectioned', description: 'Runs the script of the test.', input: scriptedInput, version: 1, permissions: ['reports:run'], answerPermissions: ['reports:approve'] })
class Sectioned {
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
  harness = await newHarness({ memory: { random: () => 0.5 }, workflows: [Sectioned], roles: { approver: ['reports:approve'] }, ...options });
  // Alice starts the runs. Bob may answer the waits of APPROVERS. Carol is an administrator.
  harness.roles.set(harness.bob, { appRoles: ['approver'] });
  return harness;
}

async function submit(h: Harness): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), 'sectioned', {})));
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

function sections(h: Harness, caller: Caller, id: RunId): Promise<SectionView[]> {
  return h.access.scope(() => h.runtime.runs.sections(caller, id));
}

/** Each section as one line: its name, its status and its waits. */
async function lines(h: Harness, id: RunId): Promise<string[]> {
  const list = await sections(h, sessionCaller(h.alice), id);
  return list.map(({ name, status, waits }) => [name, status, ...waits!.map((wait) => [wait.name, wait.status, ...(wait.tool !== undefined ? [wait.tool] : [])].join(' '))].join(' | '));
}

async function answer(h: Harness, id: RunId, name: string, value: unknown): Promise<void> {
  const wait = () => h.access.scope(async () => (await h.runtime.runs.get(sessionCaller(h.alice), id)).wait);
  await waitUntil(async () => (await status(h, id)) === 'waiting' && (await wait())?.name === name);
  const waitId = (await wait())!.id as WaitId;
  await h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.bob), id, { waitId, value }));
}

async function rejection(promise: Promise<unknown>): Promise<ZelkovaError> {
  try {
    await promise;
  } catch (error) {
    return error as ZelkovaError;
  }
  throw new Error('The promise did not reject.');
}

const ended = (h: Harness, id: RunId) => waitUntil(async () => ['succeeded', 'failed', 'cancelled'].includes((await status(h, id))!));

const ask = (ctx: WorkflowContext, name: string) => ctx.waitForInput({ name, question: 'Is it good?', schema: z.boolean(), from: APPROVERS });

describe('ctx.section', () => {
  it('gives the sections of a loop in order, with their waits, and changes no name of a step', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      await ctx.step('before', async () => 0);
      for (let round = 1; ; round += 1) {
        const draft = await ctx.section('Draft', () => ctx.step(`write-${round}`, async () => round));
        if (await ctx.section('Review', () => ask(ctx, `review-${round}`))) return draft;
      }
    };
    const id = await submit(h);
    await answer(h, id, 'review-1', false);
    await waitUntil(async () => (await lines(h, id)).at(-1) === 'Review | waiting | review-2 open');
    expect(await lines(h, id)).toEqual(['Draft | completed', 'Review | completed | review-1 answered', 'Draft | completed', 'Review | waiting | review-2 open']);
    await answer(h, id, 'review-2', true);
    await ended(h, id);

    expect((await lines(h, id)).at(-1)).toBe('Review | completed | review-2 answered');
    expect((await h.runtime.records.read(id))?.status).toBe('succeeded');
    const steps = await h.access.scope(() => h.runtime.runs.steps(sessionCaller(h.alice), id));
    expect(steps.map((step) => step.name)).toEqual(['before', 'write-1', 'write-2']);
  });

  it('shows a failed section, also if the workflow catches its error, and no wait from outside a section', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      const failing = ctx.section('Try', () => ctx.step('fail', () => Promise.reject(new ZelkovaError('non_retryable', 'No.'))));
      const code = await failing.catch((error: ZelkovaError) => error.code);
      await ask(ctx, 'outside');
      await ctx.section('Recover', async () => code);
      return ctx.section('Fail', () => Promise.reject(new ZelkovaError('non_retryable', 'Still no.')));
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');
    expect(await lines(h, id)).toEqual(['Try | failed']);
    // The section ended after the step, so the step does not retry.
    expect((await h.access.scope(() => h.runtime.runs.steps(sessionCaller(h.alice), id)))[0]).toMatchObject({ name: 'fail', status: 'failed' });
    await answer(h, id, 'outside', true);
    await ended(h, id);
    expect(await lines(h, id)).toEqual(['Try | failed', 'Recover | completed', 'Fail | failed']);
  });

  it('shows a step that failed for good as failed when a section starts or ends after it', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    script = async (_input, ctx) => {
      await ctx.step('load', () => Promise.reject(new ZelkovaError('source_unavailable', 'Down.')), { retry: { attempts: 1 } }).catch(() => {});
      return ctx.section('Hold', () => new Promise(() => {}));
    };
    const id = await submit(h);
    await waitUntil(async () => (await lines(h, id)).length === 1);
    expect(await lines(h, id)).toEqual(['Hold | running']);
    expect((await h.access.scope(() => h.runtime.runs.steps(sessionCaller(h.alice), id)))[0]?.status).toBe('failed');
  });

  it('gives the status of the run to the section in which the run stopped', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    // The workflow catches the end of the run, and a later section does not start.
    script = async (_input, ctx) => {
      await ctx.section('Approve', () => ask(ctx, 'approve')).catch(() => {});
      await ctx.section('Later', async () => 1);
    };
    const cancelled = await submit(h);
    await waitUntil(async () => (await status(h, cancelled)) === 'waiting');
    await h.access.scope(() => h.runtime.runs.cancel(sessionCaller(h.alice), cancelled));
    expect(await lines(h, cancelled)).toEqual(['Approve | cancelled | approve cancelled']);

    const late = await submit(h);
    await waitUntil(async () => (await status(h, late)) === 'waiting');
    await waitUntil(async () => {
      clock.advance(24 * 3_600_000);
      return (await status(h, late)) === 'failed';
    });
    expect(await lines(h, late)).toEqual(['Approve | failed | approve timed_out']);
  });

  it('names the tool of an approval, while it is open and after the answer', async () => {
    const h = await start();
    script = async (_input, ctx) =>
      ctx.section('Send', async () => {
        await runHooks.approval('mail/tool-1-1/approval', 'Send?', APPROVERS, 'send_email');
        return ask(ctx, 'next');
      });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');
    expect(await lines(h, id)).toEqual(['Send | waiting | mail/tool-1-1/approval open send_email']);
    await answer(h, id, 'mail/tool-1-1/approval', { approve: false });
    await answer(h, id, 'next', true);
    await ended(h, id);
    expect(await lines(h, id)).toEqual(['Send | completed | mail/tool-1-1/approval answered send_email | next answered']);
  });

  it.each<[string, Script, string]>([
    ['a section in a section', async (_, ctx) => ctx.section('Outer', () => ctx.section('Inner', async () => 1)), 'The section "Inner" starts before the section "Outer" ends.'],
    ['two sections at the same time', async (_, ctx) => Promise.all(['A', 'B'].map((name) => ctx.section(name, () => ctx.step(name, async () => 1)))), 'The section "B" starts before the section "A" ends.'],
    ['a section in a step', async (_, ctx) => ctx.step('load', () => ctx.section('Load', async () => 1)), 'The section "Load" runs inside the step "load".'],
    ...['', ' a', 'a ', 'a\nb', 'x'.repeat(101)].map((name): [string, Script, string] => [`the name ${JSON.stringify(name)}`, async (_, ctx) => ctx.section(name, async () => 1), 'A section needs a name of one line']),
  ])('refuses %s', async (_, body, message) => {
    const h = await start();
    let error: unknown;
    script = async (input, ctx) =>
      body(input, ctx).catch((reason: unknown) => {
        error = reason;
        throw reason;
      });
    const id = await submit(h);
    await ended(h, id);
    expect(await status(h, id)).toBe('failed');
    expect(error).toMatchObject({ code: 'internal', message: expect.stringContaining(message) as string });
  });

  it('accepts a name of 100 characters, and returns the value of the function', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.section('x'.repeat(100), async () => new Date(0).getTime());
    const id = await submit(h);
    await ended(h, id);
    expect((await h.access.scope(() => h.runtime.runs.get(sessionCaller(h.alice), id))).result).toBe(0);
  });

  it('works on the DBOS executor', async () => {
    const h = await start({ memory: undefined, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos: new FakeDbos() }) });
    script = async (_input, ctx) => ctx.section('Draft', () => ctx.step('draft', async () => 1));
    const id = await submit(h);
    await ended(h, id);
    expect(await lines(h, id)).toEqual(['Draft | completed']);
  });
});

describe('runs.sections', () => {
  it('gives the waits to the starter and an administrator, only names and status to an approver, and not_found to a stranger', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.section('Approve', () => ask(ctx, 'approve'));
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');

    const full = [{ name: 'Approve', status: 'waiting', waits: [{ name: 'approve', status: 'open' }] }];
    expect(await sections(h, sessionCaller(h.alice), id)).toEqual(full);
    expect(await sections(h, sessionCaller(h.carol), id)).toEqual(full);
    expect(await sections(h, sessionCaller(h.bob), id)).toEqual([{ name: 'Approve', status: 'waiting' }]);
    // An administrator without a session is a stranger to the run.
    expect((await rejection(sections(h, grantCaller(h.carol, []), id))).code).toBe('not_found');
    expect((await rejection(sections(h, sessionCaller(h.alice), 'nothing' as RunId))).code).toBe('not_found');

    // After the answer, Bob does not see the run.
    await answer(h, id, 'approve', true);
    await ended(h, id);
    expect((await rejection(sections(h, sessionCaller(h.bob), id))).code).toBe('not_found');
  });
});
