import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { Caller, RunId, WaitId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import type { ManualClock } from '../logger/support/clock.js';
import { RECV_TIMEOUT_SECONDS, Workflow, dbosExecutor, runHooks } from '../../src/runtime/index.js';
import type { RunStatus, RunView, WorkflowContext } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { grantCaller, newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

// The waits of SPECS.md, section "Router and runs", part "4. Behavior" (Waits, Answering
// a wait, The instance limit, Reading and listing), on the in-memory engine.

type Script = (input: { marker?: string }, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

const scriptedInput = z.object({ marker: z.string().optional() });

@Workflow({ name: 'asking', description: 'Runs the script of the test.', input: scriptedInput, version: 1, permissions: ['reports:run'], answerPermissions: ['reports:approve'] })
class Asking {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

@Workflow({
  name: 'asking-hour',
  description: 'Runs the script of the test, with a run timeout of one hour.',
  input: scriptedInput,
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  timeout: '1h',
})
class AskingHour {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

@Workflow({
  name: 'asking-single',
  description: 'Runs the script of the test, one run at a time.',
  input: scriptedInput,
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  concurrency: 1,
})
class AskingSingle {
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
  harness = await newHarness({ memory: { random: () => 0.5 }, workflows: [Asking, AskingHour, AskingSingle], roles: { approver: ['reports:approve'] }, ...options });
  // Alice starts the runs and also holds the permission of the approvers. Bob is an approver.
  harness.roles.set(harness.alice, { appRoles: ['reporter', 'approver'] });
  harness.roles.set(harness.bob, { appRoles: ['approver'] });
  return harness;
}

async function submit(h: Harness, workflow = 'asking', input: unknown = {}): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), workflow, input)));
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

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

function view(h: Harness, caller: Caller, id: RunId): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.get(caller, id));
}

function answer(h: Harness, caller: Caller, id: RunId, waitId: WaitId, value: unknown): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.answer(caller, id, { waitId, value }));
}

async function rejection(promise: Promise<unknown>): Promise<ZelkovaError> {
  try {
    await promise;
  } catch (error) {
    return error as ZelkovaError;
  }
  throw new Error('The promise did not reject.');
}

/** Waits until the run waits, and returns the ID of its open wait. */
async function waitingAt(h: Harness, id: RunId): Promise<WaitId> {
  await waitUntil(async () => (await status(h, id)) === 'waiting');
  return (await view(h, sessionCaller(h.alice), id)).wait!.id;
}

describe('ctx.waitForInput', () => {
  it('acceptance 28: a waiting run has a PENDING engine workflow, the status waiting, and a place in its queue', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Send it?', schema: z.boolean() });
    const before = Date.now();
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    expect(h.memory!.saved(id)!.status).toBe('PENDING');
    expect(h.memory!.receiving()).toEqual([id]);
    expect(h.memory!.executing()).toEqual([id]);
    // The run keeps its place in the instance limit.
    const { rows } = await h.pg.query<{ name: string; status: string; answer_schema: object; answerable_by: object; timeout_at: Date | null }>(
      'select name, status, answer_schema, answerable_by, timeout_at from run_waits where run_id = $1',
      [id],
    );
    expect(rows).toEqual([
      { name: 'wait-1', status: 'open', answer_schema: z.toJSONSchema(z.boolean()), answerable_by: { starter: true }, timeout_at: expect.any(Date) },
    ]);
    // A wait without a timeout option gets runtime.defaultWaitTimeout, 7 days.
    const timeoutAt = rows[0]!.timeout_at!.getTime();
    expect(timeoutAt).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(timeoutAt).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
    // The memory engine is idle: the only run waits for an answer.
    await h.memory!.idle();

    await answer(h, sessionCaller(h.alice), id, waitId, true);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toBe(true);
    const delivered = await h.pg.query<{ status: string; answered_by: string; delivered: boolean }>(
      'select status, answered_by, delivered_at is not null as delivered from run_waits where id = $1',
      [waitId],
    );
    expect(delivered.rows).toEqual([{ status: 'answered', answered_by: h.alice, delivered: true }]);
    expect(h.memory!.saved(id)!.steps.map((s) => s.name)).toEqual([
      '$start',
      '$wait:wait-1#open',
      '$wait:wait-1#read-1',
      '$recv#1',
      '$wait:wait-1#read-2',
      '$wait:wait-1#close',
      '$finish',
    ]);
  });

  it('acceptance 29: two finished steps do not run again, and the run continues after the wait', async () => {
    const h = await start();
    const calls = { one: 0, two: 0, after: 0 };
    script = async (_input, ctx) => {
      await ctx.step('one', async () => ++calls.one);
      await ctx.step('two', async () => ++calls.two);
      const value = await ctx.waitForInput({ name: 'approve', question: 'Go on?', schema: z.object({ go: z.boolean() }) });
      return ctx.step('after', async () => ({ ...value, after: ++calls.after }));
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await answer(h, sessionCaller(h.alice), id, waitId, { go: true });
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    expect(calls).toEqual({ one: 1, two: 1, after: 1 });
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ go: true, after: 1 });
  });

  it('waits again after a restart, and takes an answer that arrived during the restart', async () => {
    const h = await start();
    let before = 0;
    script = async (_input, ctx) => {
      await ctx.step('before', async () => ++before);
      return ctx.waitForInput({ question: 'Name?', schema: z.string() });
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    await h.memory!.restart(id);
    await waitUntil(() => h.memory!.receiving().includes(id));
    expect(await status(h, id)).toBe('waiting');
    await answer(h, sessionCaller(h.alice), id, waitId, 'Ada');
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toBe('Ada');
    expect(before).toBe(1);
  });

  it('acceptance 15: a wait inside a step fails the step with internal', async () => {
    const h = await start();
    script = async (_input, ctx) =>
      ctx.step('inner', async () => ctx.waitForInput({ question: 'Inside?', schema: z.boolean() }), { retry: { attempts: 1 } });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'internal', step: 'inner' });
    const { rows } = await h.pg.query('select id from run_waits where run_id = $1', [id]);
    expect(rows).toEqual([]);
  });

  it('refuses a wait name used twice with internal', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      await ctx.waitForInput({ name: 'same', question: 'One?', schema: z.boolean() });
      return ctx.waitForInput({ name: 'same', question: 'Two?', schema: z.boolean() });
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await answer(h, sessionCaller(h.alice), id, waitId, true);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'internal', step: null });
  });

  it('refuses a wait whose answer permission the workflow does not declare with internal, and opens no wait', async () => {
    const h = await start();
    // The harness declares crm:read for a different workflow. The workflow of the run does not declare it.
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean(), from: { permission: 'crm:read' } });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'internal', step: null });
    // A caller never sees the message of an internal error. The record keeps it.
    const row = await h.runtime.records.read(id);
    expect(await h.runtime.records.errorMessage(row!)).toContain('Add it to answerPermissions');
    const { rows } = await h.pg.query('select id from run_waits where run_id = $1', [id]);
    expect(rows).toEqual([]);
  });

  it('refuses a wait name that starts with $ with invalid_input, and opens no wait', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ name: '$x', question: 'Reserved?', schema: z.boolean() });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    const error = (await view(h, sessionCaller(h.alice), id)).error!;
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain('starts with "$"');
    const { rows } = await h.pg.query('select id from run_waits where run_id = $1', [id]);
    expect(rows).toEqual([]);
  });

  it('fails the run with invalid_input, naming the wait, when the saved answer fails the zod schema', async () => {
    const h = await start();
    // The JSON Schema cannot hold the refinement, so `runs.answer` accepts the value, and the run refuses it.
    script = async (_input, ctx) =>
      ctx.waitForInput({ name: 'code', question: 'The code?', schema: z.string().refine((v) => v.startsWith('ok-')) });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await answer(h, sessionCaller(h.alice), id, waitId, 'bad');
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'invalid_input', step: 'code' });
  });

  it('acceptance 13: the time of a wait does not count toward the run timeout', async () => {
    const clock: ManualClock = manualClock();
    const h = await start({ clock });
    let phase = '';
    script = async (_input, ctx) => {
      await ctx.step('first', async () => {
        phase = 'first';
        await clock.sleep(50 * 60_000);
        return 1;
      }, { timeout: '2h' });
      await ctx.waitForInput({ question: 'Go on?', schema: z.boolean() });
      await ctx.step('second', async () => {
        phase = 'second';
        await clock.sleep(11 * 60_000);
        return 2;
      }, { timeout: '2h' });
      return 'done';
    };
    const id = await submit(h, 'asking-hour');
    await waitUntil(() => phase === 'first');
    clock.advance(50 * 60_000);
    const waitId = await waitingAt(h, id);

    clock.advance(2 * 24 * 60 * 60_000);
    await settle();
    expect(await status(h, id)).toBe('waiting');
    await answer(h, sessionCaller(h.alice), id, waitId, true);
    await waitUntil(() => phase === 'second');
    clock.advance(9 * 60_000);
    await settle();
    expect(await status(h, id)).toBe('running');

    clock.advance(2 * 60_000);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'timeout' });
    const row = await h.runtime.records.read(id);
    expect(Number(row!.active_ms)).toBeLessThan(2 * 60 * 60_000);
  });

  it('acceptance 24: the engine and the plain columns of run_waits hold no question and no answer', async () => {
    const h = await start();
    const marker = 'MARKER-24-wait';
    script = async (input, ctx) => {
      const first = await ctx.step('first', async () => `${input.marker} step`);
      const value = await ctx.waitForInput({ question: `${input.marker} question`, schema: z.string(), default: `${input.marker} default` });
      return { first, value };
    };
    const id = await submit(h, 'asking', { marker });
    const waitId = await waitingAt(h, id);
    await answer(h, sessionCaller(h.alice), id, waitId, `${marker} answer`);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    expect(JSON.stringify(h.memory!.all())).not.toContain('MARKER');
    const { rows: columns } = await h.pg.query<{ column_name: string }>(
      `select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'run_waits' and column_name not like '%\\_enc'`,
    );
    const names = columns.map((c) => `"${c.column_name}"`);
    const { rows } = await h.pg.query<{ t: string }>(`select row_to_json(r)::text as t from (select ${names.join(', ')} from run_waits) r`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.t).not.toContain('MARKER');
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ first: `${marker} step`, value: `${marker} answer` });
  });
});

describe('runs.answer', () => {
  it('acceptance 9: refuses the starter, wakes the run for an approver, and the run keeps the starter permissions', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      const value = await ctx.waitForInput({ question: 'Approve the report?', schema: z.boolean(), from: APPROVERS });
      return { value, accountId: runHooks.current().accountId };
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    const denied = await rejection(answer(h, sessionCaller(h.alice), id, waitId, true));
    expect(denied.code).toBe('permission_denied');
    await answer(h, sessionCaller(h.bob), id, waitId, true);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ value: true, accountId: h.alice });
    const { rows } = await h.pg.query<{ answered_by: string }>('select answered_by from run_waits where id = $1', [waitId]);
    expect(rows).toEqual([{ answered_by: h.bob }]);
  });

  it('acceptance 10: of two answers at once, one is accepted and the other gets conflict', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Pick one.', schema: z.string() });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    const results = await Promise.allSettled([
      answer(h, sessionCaller(h.alice), id, waitId, 'first'),
      answer(h, sessionCaller(h.alice), id, waitId, 'second'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((refused.reason as ZelkovaError).code).toBe('conflict');
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    // A later answer for the closed wait also gets conflict.
    expect((await rejection(answer(h, sessionCaller(h.alice), id, waitId, 'third'))).code).toBe('conflict');
  });

  it('refuses a value that fails the JSON Schema with invalid_input, and a wrong wait ID with conflict', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'How many?', schema: z.object({ count: z.number().int() }) });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    const invalid = await rejection(answer(h, sessionCaller(h.alice), id, waitId, { count: 'many' }));
    expect(invalid.code).toBe('invalid_input');
    expect(invalid.details?.issues).toBeDefined();
    const wrong = await rejection(answer(h, sessionCaller(h.alice), id, 'wait_01KB0000000000000000000000' as WaitId, { count: 1 }));
    expect(wrong.code).toBe('conflict');
    const missing = await rejection(answer(h, sessionCaller(h.alice), 'run_01KB0000000000000000000000' as RunId, waitId, { count: 1 }));
    expect(missing.code).toBe('not_found');
    expect(await status(h, id)).toBe('waiting');
  });

  it('refuses an answer through an OAuth client for a humanOnly wait with permission_denied', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Approve?', schema: z.boolean(), humanOnly: true });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    const denied = await rejection(answer(h, grantCaller(h.alice, ['reports:run']), id, waitId, true));
    expect(denied.code).toBe('permission_denied');
    await answer(h, sessionCaller(h.alice), id, waitId, true);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
  });

  it('opens an approval through RunHooks.approval, for a person only', async () => {
    const h = await start();
    script = async () => runHooks.approval('send-email/approval', 'Send the email?', APPROVERS);
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    const { rows } = await h.pg.query<{ name: string; answerable_by: object }>('select name, answerable_by from run_waits where id = $1', [waitId]);
    expect(rows).toEqual([{ name: 'send-email/approval', answerable_by: { ...APPROVERS, humanOnly: true } }]);

    expect((await rejection(answer(h, grantCaller(h.bob, ['reports:approve']), id, waitId, { approve: true }))).code).toBe('permission_denied');
    await answer(h, sessionCaller(h.bob), id, waitId, { approve: false, note: 'Not now.' });
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    // The answer holds the account that answered, for the `tool.call` entry of the tool.
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ approve: false, note: 'Not now.', approver: h.bob });
  });
});

describe('reads of a waiting run', () => {
  it('acceptance 20: an approver sees the question, but not the result or the error message', async () => {
    const h = await start();
    script = async (_input, ctx) => {
      await ctx.step('draft', async () => 'draft');
      return ctx.waitForInput({ question: 'Approve the draft?', schema: z.boolean(), from: APPROVERS });
    };
    const id = await submit(h);
    const waitId = await waitingAt(h, id);

    const approverView = await view(h, sessionCaller(h.bob), id);
    expect(approverView.wait).toMatchObject({ id: waitId, name: 'wait-1', question: 'Approve the draft?', mayAnswer: true, timeoutAt: expect.any(String) });
    expect(approverView.wait!.answerSchema).toEqual(z.toJSONSchema(z.boolean()));
    expect(approverView).not.toHaveProperty('result');
    expect(approverView).not.toHaveProperty('error');
    // The starter sees the wait too, but the rule excludes her.
    expect((await view(h, sessionCaller(h.alice), id)).wait).toMatchObject({ id: waitId, mayAnswer: false });
    // Carol, an administrator, sees the run, but she does not hold the permission of the rule.
    expect((await view(h, sessionCaller(h.carol), id)).wait).toMatchObject({ mayAnswer: false });

    await answer(h, sessionCaller(h.bob), id, waitId, true);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    // After the wait, the approver may not see the run.
    expect((await rejection(view(h, sessionCaller(h.bob), id))).code).toBe('not_found');
  });

  it("lists with waiting: 'mine' the runs with an open wait that the caller may answer", async () => {
    const h = await start();
    script = async (input, ctx) =>
      input.marker === 'approvers'
        ? ctx.waitForInput({ question: 'For the approvers.', schema: z.boolean(), from: APPROVERS })
        : ctx.waitForInput({ question: 'For the starter.', schema: z.boolean() });
    const forApprovers = await submit(h, 'asking', { marker: 'approvers' });
    const forStarter = await submit(h, 'asking', { marker: 'starter' });
    await waitingAt(h, forApprovers);
    await waitingAt(h, forStarter);

    const list = (caller: Caller, query = {}) =>
      h.access.scope(() => h.runtime.runs.list(caller, { waiting: 'mine', ...query }));
    expect((await list(sessionCaller(h.bob))).items.map((r) => r.id)).toEqual([forApprovers]);
    expect((await list(sessionCaller(h.alice))).items.map((r) => r.id)).toEqual([forStarter]);
    expect((await list(sessionCaller(h.carol))).items).toEqual([]);

    const first = await list(sessionCaller(h.alice), { limit: 1 });
    expect(first.items.map((r) => r.id)).toEqual([forStarter]);
    expect(first.next).toBeUndefined();
    expect((await list(sessionCaller(h.bob), { status: 'running' })).items).toEqual([]);
  });
});

describe('the place of a waiting run', () => {
  it('acceptance 25: with concurrency: 1, a second run stays queued until the waiting run finishes', async () => {
    const h = await start();
    script = async (input, ctx) => (input.marker === 'first' ? ctx.waitForInput({ question: 'Done?', schema: z.boolean() }) : 'second');
    const first = await submit(h, 'asking-single', { marker: 'first' });
    const waitId = await waitingAt(h, first);
    const second = await submit(h, 'asking-single', { marker: 'second' });
    await settle(100);
    expect(await status(h, second)).toBe('queued');

    await answer(h, sessionCaller(h.alice), first, waitId, true);
    await waitUntil(async () => (await status(h, second)) === 'succeeded');
    expect(await status(h, first)).toBe('succeeded');
  });

  it('acceptance 26: with runtime.maxRunning: 2, two waiting runs hold both places of the instance', async () => {
    const h = await start({ settings: { maxRunning: 2 } });
    script = async (input, ctx) => (input.marker === 'wait' ? ctx.waitForInput({ question: 'Done?', schema: z.boolean() }) : 'ran');
    const waiting = [await submit(h, 'asking', { marker: 'wait' }), await submit(h, 'asking', { marker: 'wait' })];
    const waitIds = [await waitingAt(h, waiting[0]!), await waitingAt(h, waiting[1]!)];
    const more = [await submit(h, 'asking-hour', { marker: 'go' }), await submit(h, 'asking-single', { marker: 'go' })];
    await settle(100);
    expect(await Promise.all(more.map((id) => status(h, id)))).toEqual(['queued', 'queued']);

    await answer(h, sessionCaller(h.alice), waiting[0]!, waitIds[0]!, true);
    await waitUntil(async () => (await Promise.all(more.map((id) => status(h, id)))).every((s) => s === 'succeeded'));
    expect(await status(h, waiting[1]!)).toBe('waiting');
  });
});

describe('the DBOS executor', () => {
  it('waits in DBOS.recv on the topic of the wait, and runs.answer calls DBOS.send with no content', async () => {
    const dbos = new FakeDbos();
    const h = await start({ memory: undefined, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos }) });
    script = async (_input, ctx) => ctx.waitForInput({ question: 'Yes?', schema: z.boolean() });
    const id = await submit(h);
    const waitId = await waitingAt(h, id);
    await waitUntil(() => dbos.recvs.length === 1);
    expect(dbos.recvs).toEqual([{ workflowID: id, topic: `wait:${waitId}`, timeoutSeconds: RECV_TIMEOUT_SECONDS }]);

    await answer(h, sessionCaller(h.alice), id, waitId, true);
    expect(dbos.sends).toEqual([{ workflowID: id, message: null, topic: `wait:${waitId}` }]);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
  });
});
