import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { AccountId, Caller, RunId } from '../../src/contracts/index.js';
import type { AnswerRule } from '../../src/access/index.js';
import { Workflow, dbosExecutor, runHooks } from '../../src/runtime/index.js';
import type { ReloginRuleSource, RunStatus, RunView, WorkflowContext } from '../../src/runtime/index.js';
import { FakeDbos } from './support/fake-dbos.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

// The re-login waits of SPECS.md, section "Router and runs", part "4. Behavior"
// (Re-login waits), and the acceptance tests of section "Browser connections" that name
// #413. A fake rule source stands in for the browser module, and a step that throws the
// error of a failed session check stands in for the browser adapter.

/** The error of a failed session check of the connection `portal`. */
function rejected(sessionVersion = 3): ZelkovaError {
  return new ZelkovaError('source_unavailable', 'The session of portal expired.', {
    reason: 'credential_rejected',
    connection: 'portal',
    sessionVersion,
  });
}

type Script = (ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;
/** The number of calls of `visit` for each run. */
const calls = new Map<string, number>();
/** What `visit` does at its nth call: throw the error, or return the call number. */
let visit: (n: number) => ZelkovaError | null = () => null;

/** The step of the fake adapter. It returns the number of the call that succeeded. */
function visitStep(ctx: WorkflowContext, attempts = 1): Promise<unknown> {
  return ctx.step(
    'visit',
    async () => {
      const n = (calls.get(ctx.runId) ?? 0) + 1;
      calls.set(ctx.runId, n);
      const error = visit(n);
      if (error !== null) throw error;
      return { call: n };
    },
    { retry: { attempts, initial: '1ms', max: '1ms' } },
  );
}

@Workflow({ name: 'visit-portal', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class VisitPortal {
  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx);
  }
}

let harness: Harness | undefined;
/** Each call of the rule source: the connection and the session version. */
let asked: Array<[string, number | null]> = [];

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
  visit = () => null;
  calls.clear();
  asked = [];
});

/** Starts the harness. Alice starts the runs. Bob owns `portal`. Carol is an administrator. */
async function start(options: HarnessOptions = {}, rule?: (h: Harness) => AnswerRule | 'retry' | null): Promise<Harness> {
  const h = await newHarness({ memory: { random: () => 0.5 }, workflows: [VisitPortal], ...options });
  harness = h;
  h.roles.set(h.bob, {});
  const source: ReloginRuleSource = async (connection, version) => {
    asked.push([connection, version]);
    if (rule !== undefined) return rule(h);
    return connection === 'portal' ? { account: h.bob, humanOnly: true } : null;
  };
  h.runtime.relogins.setRuleSource(source);
  return h;
}

async function submit(h: Harness): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), 'visit-portal', {})));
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

function view(h: Harness, caller: Caller, id: RunId): Promise<RunView> {
  return h.access.scope(() => h.runtime.runs.get(caller, id));
}

/** What a saved session of `portal` does: answers each open re-login wait in the transaction, then wakes the runs. */
async function login(h: Harness, by: AccountId): Promise<number> {
  const answered = await h.store.transaction((tx) => h.runtime.relogins.answer('portal', by, tx));
  await h.runtime.relogins.wake('portal');
  return answered;
}

async function waitNames(h: Harness, id: RunId): Promise<string[]> {
  const { rows } = await h.pg.query<{ name: string }>('select name from run_waits where run_id = $1 order by name', [id]);
  return rows.map((row) => row.name);
}

async function rejection(promise: Promise<unknown>): Promise<ZelkovaError> {
  try {
    await promise;
  } catch (error) {
    return error as ZelkovaError;
  }
  throw new Error('The promise did not reject.');
}

const engines: Array<[string, () => HarnessOptions]> = [
  ['the in-memory engine', () => ({})],
  [
    'DBOS on PGlite',
    () => ({ memory: undefined, executor: dbosExecutor({ instanceId: 'host-1', databaseUrl: 'postgres://db/zelkova', dbos: new FakeDbos() }) }),
  ],
];

describe.each(engines)('a re-login wait on %s', (_engine, options) => {
  it('acceptance 28 and 29: the run waits for the owner, and continues with attempt 2 after the login, with no retry used', async () => {
    const h = await start(options());
    visit = (n) => (n === 1 ? rejected(3) : null);
    script = (ctx) => visitStep(ctx, 1);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');
    expect(asked).toEqual([['portal', 3]]);
    expect(await waitNames(h, id)).toEqual(['relogin:portal:1']);

    // The owner sees the run in the Inbox. A different member does not.
    const mine = (caller: Caller) => h.access.scope(() => h.runtime.runs.list(caller, { waiting: 'mine' }));
    expect((await mine(sessionCaller(h.bob))).items.map((run) => run.id)).toEqual([id]);
    expect((await mine(sessionCaller(h.alice))).items).toEqual([]);
    const seen = await view(h, sessionCaller(h.bob), id);
    expect(seen.wait).toMatchObject({
      name: 'relogin:portal:1',
      question: 'Log in to portal again. /connections/portal/login',
      mayAnswer: true,
      relogin: { connection: 'portal', loginViewUrl: '/connections/portal/login' },
    });
    const { rows } = await h.pg.query<{ answerable_by: object }>('select answerable_by from run_waits where run_id = $1', [id]);
    expect(rows).toEqual([{ answerable_by: { account: h.bob, humanOnly: true } }]);

    expect(await login(h, h.bob)).toBe(1);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    // The step has one attempt in its retry policy, and the attempt after the login still ran.
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ call: 2 });
    const answered = await h.pg.query<{ status: string; answered_by: string }>('select status, answered_by from run_waits where run_id = $1', [id]);
    expect(answered.rows).toEqual([{ status: 'answered', answered_by: h.bob }]);
  });

  it('acceptance 31: three runs that wait on portal all continue after one login', async () => {
    const h = await start(options());
    visit = (n) => (n === 1 ? rejected() : null);
    script = (ctx) => visitStep(ctx);
    const ids = [await submit(h), await submit(h), await submit(h)];
    await waitUntil(async () => (await Promise.all(ids.map((id) => status(h, id)))).every((s) => s === 'waiting'));

    expect(await login(h, h.bob)).toBe(3);
    await waitUntil(async () => (await Promise.all(ids.map((id) => status(h, id)))).every((s) => s === 'succeeded'));
  });
});

describe('a re-login wait', () => {
  it('acceptance 30: a form answer through runs.answer gets invalid_input with login_required, and the wait stays open', async () => {
    const h = await start();
    visit = (n) => (n === 1 ? rejected() : null);
    script = (ctx) => visitStep(ctx);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');
    const wait = (await view(h, sessionCaller(h.bob), id)).wait!;

    const refused = await rejection(h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.bob), id, { waitId: wait.id, value: {} })));
    expect(refused.code).toBe('invalid_input');
    expect(refused.details?.reason).toBe('login_required');
    // A caller whom the rule does not allow gets permission_denied, as for each wait.
    const denied = await rejection(h.access.scope(() => h.runtime.runs.answer(sessionCaller(h.alice), id, { waitId: wait.id, value: {} })));
    expect(denied.code).toBe('permission_denied');
    expect(await status(h, id)).toBe('waiting');
    const { rows } = await h.pg.query<{ status: string }>('select status from run_waits where id = $1', [wait.id]);
    expect(rows).toEqual([{ status: 'open' }]);
  });

  it('acceptance 32: a source_unavailable error with no credential_rejected, or with no connection, uses the retries of the step', async () => {
    const h = await start();
    const errors = [
      new ZelkovaError('source_unavailable', 'The site is down.', { reason: 'connection_failed', connection: 'portal' }),
      new ZelkovaError('source_unavailable', 'The API rejected the key.', { reason: 'credential_rejected' }),
    ];
    visit = (n) => errors[n - 1] ?? null;
    script = (ctx) => visitStep(ctx, 3);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ call: 3 });
    expect(await waitNames(h, id)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('acceptance 33: a step that started a repeatSafe: false tool opens no wait, and fails with non_retryable', async () => {
    const h = await start();
    visit = () => rejected();
    script = async (ctx) => {
      try {
        return await ctx.step('send', async () => {
          await runHooks.markUnsafe('send_order');
          throw rejected();
        });
      } catch (error) {
        const failure = error as ZelkovaError;
        throw new ZelkovaError(failure.code, JSON.stringify(failure.details));
      }
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    const failed = await view(h, sessionCaller(h.alice), id);
    expect(failed.error?.code).toBe('non_retryable');
    // The error keeps the cause, so a person sees it.
    expect(JSON.parse(failed.error!.message)).toMatchObject({ reason: 'credential_rejected', connection: 'portal', cause: 'source_unavailable' });
    expect(await waitNames(h, id)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('acceptance 35: a step opens no fourth wait; it then uses its retries and fails', async () => {
    const h = await start();
    visit = () => rejected();
    script = (ctx) => visitStep(ctx, 2);
    const id = await submit(h);
    for (let k = 1; k <= 3; k += 1) {
      await waitUntil(async () => (await status(h, id)) === 'waiting' && (await waitNames(h, id)).length === k);
      expect(await login(h, h.bob)).toBe(1);
    }
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect(await waitNames(h, id)).toEqual(['relogin:portal:1', 'relogin:portal:2', 'relogin:portal:3']);
    // Three attempts before the logins, then the fourth attempt and its one retry.
    expect(calls.get(id)).toBe(5);
    expect((await view(h, sessionCaller(h.alice), id)).error?.code).toBe('source_unavailable');
  });

  it("acceptance 37: a 'retry' result opens no wait and runs the next attempt at once, as a re-login", async () => {
    const h = await start({}, () => 'retry');
    visit = (n) => (n === 1 ? rejected(4) : null);
    script = (ctx) => visitStep(ctx, 1);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ call: 2 });
    expect(asked).toEqual([['portal', 4]]);
    expect(await waitNames(h, id)).toEqual([]);
  });

  it('a replay during the wait runs no attempt again, and keeps the name of the wait', async () => {
    const h = await start();
    visit = (n) => (n === 1 ? rejected() : null);
    script = (ctx) => visitStep(ctx, 1);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');

    await h.memory!.restart(id);
    await waitUntil(() => h.memory!.receiving().includes(id));
    expect(calls.get(id)).toBe(1);
    expect(asked).toHaveLength(1);
    await login(h, h.bob);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((await view(h, sessionCaller(h.alice), id)).result).toEqual({ call: 2 });
    expect(await waitNames(h, id)).toEqual(['relogin:portal:1']);
  });

  it('a connection that the rule source does not know gives an ordinary retryable error', async () => {
    const h = await start({}, () => null);
    visit = () => rejected();
    script = (ctx) => visitStep(ctx, 2);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect(calls.get(id)).toBe(2);
    expect(await waitNames(h, id)).toEqual([]);
  });

  it('acceptance 36: a wait with the rule of the administrators logs that the connection has no owner', async () => {
    const h = await start({}, () => ({ permission: 'zelkova:adapters', humanOnly: true }));
    visit = (n) => (n === 1 ? rejected() : null);
    script = (ctx) => visitStep(ctx);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'waiting');
    await h.logger.flush();
    const { rows } = await h.pg.query<{ meta: Record<string, unknown> }>(`select meta from logs where kind = 'wait' and run_id = $1`, [id]);
    expect(rows.map((row) => row.meta)).toEqual([{ event: 'opened', noOwner: true }]);
    expect(await login(h, h.carol)).toBe(1);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
  });

  it('a re-login wait that times out fails the run with timeout', async () => {
    const h = await start({ settings: { defaultWaitTimeout: '100ms' } });
    visit = () => rejected();
    script = (ctx) => visitStep(ctx);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error).toMatchObject({ code: 'timeout', step: 'relogin:portal:1' });
  });

  it("acceptance 38: ctx.waitForInput refuses a wait name that starts with 'relogin:'", async () => {
    const h = await start();
    script = (ctx) => ctx.waitForInput({ name: 'relogin:x', question: 'Log in?', schema: z.object({}) });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, sessionCaller(h.alice), id)).error?.code).toBe('invalid_input');
    expect(await waitNames(h, id)).toEqual([]);
  });
});
