import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';

import { manualClock } from '../logger/support/clock.js';
import type { ManualClock } from '../logger/support/clock.js';
import { INTERNAL_MESSAGE, NonRetryableError, Workflow, runHooks } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';
import { newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness, HarnessOptions } from './support/harness.js';

/** The body of the scripted workflows. Each test sets it. */
type Script = (input: { marker?: string }, ctx: WorkflowContext) => Promise<unknown>;
let script: Script = async () => null;

const scriptedInput = z.object({ marker: z.string().optional() });

@Workflow({ name: 'scripted', description: 'Runs the script of the test.', input: scriptedInput, version: 1, permissions: ['reports:run'] })
class Scripted {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

@Workflow({
  name: 'scripted-hour',
  description: 'Runs the script of the test, with a run timeout of one hour.',
  input: scriptedInput,
  version: 1,
  permissions: ['reports:run'],
  timeout: '1h',
})
class ScriptedHour {
  run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
    return script(input, ctx);
  }
}

function lane(name: string) {
  @Workflow({ name, description: `The lane ${name}.`, input: scriptedInput, version: 1, permissions: ['reports:run'] })
  class Lane {
    run(input: { marker?: string }, ctx: WorkflowContext): Promise<unknown> {
      return script(input, ctx);
    }
  }
  return Lane;
}

const LANES = [lane('lane-a'), lane('lane-b'), lane('lane-c')];

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  script = async () => null;
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  harness = await newHarness({ memory: { random: () => 0.5 }, workflows: [Scripted, ScriptedHour, ...LANES], ...options });
  return harness;
}

async function submit(h: Harness, workflow = 'scripted', input: unknown = {}): Promise<RunId> {
  const { run } = await h.access.scope(() => h.runtime.router.submit(request(sessionCaller(h.alice), workflow, input)));
  return run.id;
}

const FINISHED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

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
async function drive(h: Harness, clock: ManualClock, id: RunId, stepMs = 250): Promise<void> {
  for (let i = 0; i < 2_000; i += 1) {
    if (FINISHED.includes((await status(h, id))!)) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
    clock.advance(stepMs);
  }
  throw new Error('The run did not finish.');
}

async function view(h: Harness, id: RunId) {
  return h.access.scope(() => h.runtime.runs.get(sessionCaller(h.alice), id));
}

async function stepEntries(h: Harness, id: RunId) {
  await h.logger.flush();
  const { rows } = await h.pg.query<{ name: string; outcome: string; error_code: string | null; meta: Record<string, unknown>; has_data: boolean }>(
    `select name, outcome, error_code, meta, data_enc is not null as has_data from logs where kind = 'step' and run_id = $1 order by id`,
    [id],
  );
  return rows;
}

describe('steps and retries', () => {
  it('acceptance 6: runs three attempts with backoff for a step that fails with source_unavailable twice, and the run succeeds', async () => {
    const clock = manualClock();
    const retried: string[] = [];
    const finished: string[] = [];
    const metrics = { stepRetried: (workflow: string) => retried.push(workflow), runFinished: (outcome: string) => finished.push(outcome) };
    const h = await start({ clock, metrics });
    const times: number[] = [];
    script = async (_input, ctx) =>
      ctx.step('load', async () => {
        times.push(clock.now().getTime());
        if (times.length <= 2) throw new ZelkovaError('source_unavailable', 'The CRM is down.');
        return { rows: 3 };
      });

    const id = await submit(h);
    await drive(h, clock, id);
    // The metrics `zelkova.steps.retries` and `zelkova.runs.finished` receive the retries and the outcome.
    expect(retried).toEqual(['scripted', 'scripted']);
    expect(finished).toEqual(['succeeded']);

    expect(await view(h, id)).toMatchObject({ status: 'succeeded', result: { rows: 3 } });
    expect(times).toHaveLength(3);
    // Exponential from 1s, with no jitter at random() = 0.5.
    expect([times[1]! - times[0]!, times[2]! - times[1]!]).toEqual([1_000, 2_000]);
    expect((await stepEntries(h, id)).map((e) => [e.outcome, e.error_code, e.meta])).toEqual([
      ['error', 'source_unavailable', { attempt: 1, retry: true }],
      ['error', 'source_unavailable', { attempt: 2, retry: true }],
      ['ok', null, { attempt: 3 }],
    ]);
    expect(h.memory!.saved(id)!.steps.map((s) => s.name)).toEqual(['$start', 'load#1', '$sleep#1', 'load#2', '$sleep#2', 'load#3', '$finish']);
  });

  it('applies the jitter, the cap at max, a fixed backoff and retryAfter', async () => {
    const clock = manualClock();
    const h = await start({ clock, memory: { random: () => 0 } });
    const times: number[] = [];
    script = async (_input, ctx) => {
      await ctx
        .step('capped', async () => {
          times.push(clock.now().getTime());
          throw new ZelkovaError('rate_limited', 'Slow down.');
        }, { retry: { attempts: 3, initial: '10s', max: '15s' } })
        .catch(() => null);
      return ctx.step('asked', async () => {
        times.push(clock.now().getTime());
        if (times.length === 4) throw new ZelkovaError('rate_limited', 'Slow down.', { retryAfter: '7s' });
        return 'ok';
      }, { retry: { backoff: 'fixed', initial: '1s' } });
    };

    const id = await submit(h);
    await drive(h, clock, id);

    expect((await view(h, id)).status).toBe('succeeded');
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    // random() = 0 gives -20%: 10s becomes 8s, and 20s is capped at 15s and becomes 12s.
    expect([gaps[0], gaps[1], gaps[3]]).toEqual([8_000, 12_000, 7_000]);
  });

  it('acceptance 7: fails the run at once with permission_denied and the name of the step', async () => {
    const h = await start();
    let calls = 0;
    script = async (_input, ctx) =>
      ctx.step('read-crm', async () => {
        calls += 1;
        throw new ZelkovaError('permission_denied', 'The caller lacks crm:read.', { missing: ['crm:read'] });
      });

    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');

    expect(calls).toBe(1);
    expect((await view(h, id)).error).toEqual({ code: 'permission_denied', step: 'read-crm', message: 'The caller lacks crm:read.' });
    expect((await stepEntries(h, id)).map((e) => e.meta)).toEqual([{ attempt: 1, retry: false }]);
  });

  it('retries a step timeout as timeout, and aborts the signal of the step', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    const signals: AbortSignal[] = [];
    script = async (_input, ctx) =>
      ctx.step('slow', async () => {
        signals.push(ctx.signal);
        if (signals.length === 1) await new Promise(() => {});
        return 'done';
      }, { timeout: '10s' });

    const id = await submit(h);
    await drive(h, clock, id, 1_000);

    expect((await view(h, id)).result).toBe('done');
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect((signals[0]!.reason as ZelkovaError).code).toBe('timeout');
    expect((await stepEntries(h, id)).map((e) => e.error_code)).toEqual(['timeout', null]);
  });

  it('does not retry a timeout that the function of the step throws, and fails the run with timeout', async () => {
    const h = await start();
    let calls = 0;
    // An adapter gives this error when its own call takes too long. Only a step timeout is retried.
    script = async (_input, ctx) =>
      ctx.step('read-crm', async () => {
        calls += 1;
        throw new ZelkovaError('timeout', 'The CRM did not answer in time.', { operation: 'read' });
      });

    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');

    expect(calls).toBe(1);
    expect((await view(h, id)).error).toEqual({ code: 'timeout', step: 'read-crm', message: 'The CRM did not answer in time.' });
    expect((await stepEntries(h, id)).map((e) => [e.error_code, e.meta])).toEqual([['timeout', { attempt: 1, retry: false }]]);
  });

  it('stops the retries for a NonRetryableError, and gives non_retryable', async () => {
    const h = await start();
    let calls = 0;
    script = async (_input, ctx) =>
      ctx.step('send', async () => {
        calls += 1;
        throw new NonRetryableError('Do not send twice.');
      });
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect(calls).toBe(1);
    expect((await view(h, id)).error).toEqual({ code: 'non_retryable', step: 'send', message: 'Do not send twice.' });
  });

  it('refuses a step result that JSON changes, and a step name used twice, with internal', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.step('when', async () => new Date());
    const dated = await submit(h);
    await waitUntil(async () => (await status(h, dated)) === 'failed');
    expect((await view(h, dated)).error).toMatchObject({ code: 'internal', step: 'when' });

    script = async (_input, ctx) => {
      await ctx.step('same', async () => 1);
      return ctx.step('same', async () => 2);
    };
    const twice = await submit(h);
    await waitUntil(async () => (await status(h, twice)) === 'failed');
    expect((await view(h, twice)).error).toMatchObject({ code: 'internal' });
  });

  it('refuses a step name that starts with $ with invalid_input, in ctx.step and in RunHooks.reserveStep', async () => {
    const h = await start();
    script = async (_input, ctx) => ctx.step('$x', async () => 1);
    const stepped = await submit(h);
    await waitUntil(async () => (await status(h, stepped)) === 'failed');
    const error = (await view(h, stepped)).error!;
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain('starts with "$"');

    let reserved: unknown;
    script = async () => {
      try {
        runHooks.reserveStep('$sleep');
      } catch (caught) {
        reserved = caught;
      }
      return null;
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    expect((reserved as ZelkovaError).code).toBe('invalid_input');
  });

  it('refuses a step result over runtime.maxStepResultBytes with internal', async () => {
    const h = await start({ settings: { maxStepResultBytes: 16 } });
    script = async (_input, ctx) => ctx.step('large', async () => 'x'.repeat(32));
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, id)).error).toMatchObject({ code: 'internal', step: 'large' });
  });

  it('gives ctx.idempotencyKey only inside a step, and runs RunHooks.current and RunHooks.subStep', async () => {
    const h = await start();
    let outside: unknown;
    script = async (_input, ctx) => {
      try {
        void ctx.idempotencyKey;
      } catch (error) {
        outside = error;
      }
      const atRun = runHooks.current();
      const inStep = await ctx.step('key', async () => ({ key: ctx.idempotencyKey, step: runHooks.current().step }));
      const sub = await runHooks.subStep('model.turn-1', async () => runHooks.current().step);
      return { inStep, sub, atRun: { runId: atRun.runId, step: atRun.step, accountId: atRun.accountId } };
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    expect((outside as ZelkovaError).code).toBe('internal');
    expect((await view(h, id)).result).toEqual({
      inStep: { key: `${id}:key`, step: 'key' },
      sub: 'model.turn-1',
      atRun: { runId: id, step: null, accountId: h.alice },
    });
    expect(() => runHooks.current()).toThrow(ZelkovaError);
  });

  it('reserves a name with RunHooks.reserveStep, and refuses a name that a step of the run uses', async () => {
    const h = await start();
    const codes = async (fn: () => unknown): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (error) {
        return (error as ZelkovaError).code;
      }
    };
    script = async (_input, ctx) => {
      await ctx.step('draft', async () => 1);
      const afterStep = await codes(() => runHooks.reserveStep('draft'));
      runHooks.reserveStep('call');
      const stepAfter = await codes(() => ctx.step('call', async () => 2));
      return { afterStep, stepAfter };
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    expect((await view(h, id)).result).toEqual({ afterStep: 'internal', stepAfter: 'internal' });
    expect(() => runHooks.reserveStep('draft')).toThrow(ZelkovaError);
  });
});

describe('the wrapper', () => {
  it('acceptance 8 of the core contracts: wraps a TypeError as internal, does not retry, and omits the message', async () => {
    const h = await start();
    let calls = 0;
    script = async (_input, ctx) =>
      ctx.step('parse', async () => {
        calls += 1;
        throw new TypeError('MARKER-te-55 is not a function');
      });

    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');

    expect(calls).toBe(1);
    const run = await view(h, id);
    expect(run.error).toEqual({ code: 'internal', step: 'parse', message: INTERNAL_MESSAGE });
    expect(JSON.stringify(run)).not.toContain('MARKER-te-55');
    // The record keeps the message encrypted, and the log entry keeps the stack in `data_enc`.
    const row = await h.runtime.records.read(id);
    expect(await h.runtime.records.errorMessage(row!)).toBe('MARKER-te-55 is not a function');
    const entries = await stepEntries(h, id);
    expect(entries).toEqual([{ name: 'parse', outcome: 'error', error_code: 'internal', meta: { attempt: 1, retry: false }, has_data: true }]);
  });

  it('wraps a plain error outside a step as internal, with no step', async () => {
    const h = await start();
    script = async () => {
      throw new RangeError('Out of range.');
    };
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, id)).error).toEqual({ code: 'internal', step: null, message: INTERNAL_MESSAGE });
  });

  it('acceptance 24: the engine holds the run ID and ciphertext only, and a replay decrypts the saved results', async () => {
    const h = await start();
    const marker = 'MARKER-24-c0ffee';
    const calls = { first: 0, second: 0 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    script = async (input, ctx) => {
      const first = await ctx.step('first', async () => {
        calls.first += 1;
        return { note: `${input.marker} one` };
      });
      const second = await ctx.step('second', async () => {
        calls.second += 1;
        entered += 1;
        if (entered === 1) await new Promise(() => {}); // The first execution stops here, as at a crash.
        await gate;
        return `${input.marker} two`;
      });
      return { first, second };
    };

    const id = await submit(h, 'scripted', { marker });
    await waitUntil(() => entered === 1);
    await h.memory!.restart(id);
    release();
    await waitUntil(async () => (await status(h, id)) === 'succeeded');

    expect(calls).toEqual({ first: 1, second: 2 });
    expect((await view(h, id)).result).toEqual({ first: { note: `${marker} one` }, second: `${marker} two` });

    const saved = h.memory!.all();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.input).toEqual({ runId: id });
    expect(JSON.stringify(saved)).not.toContain(marker);
    const first = saved[0]!.steps.find((s) => s.name === 'first#1')!.output as { ok: string };
    expect(Buffer.from(first.ok, 'base64').toString('utf8')).not.toContain('one');
  });

  it('executes a run once when restart comes soon after the enqueue', async () => {
    const h = await start();
    let calls = 0;
    script = async (_input, ctx) => ctx.step('once', async () => ++calls);
    const id = await submit(h);
    // The restart comes soon after the enqueue, possibly before the queue starts the run.
    await h.memory!.restart(id);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    await h.memory!.idle();
    expect(calls).toBe(1);
  });

  it('ends at once when the run is already finished', async () => {
    const h = await start();
    let calls = 0;
    script = async (_input, ctx) => ctx.step('once', async () => ++calls);
    const id = await submit(h);
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    await h.memory!.restart(id);
    await h.memory!.idle();
    expect(calls).toBe(1);
  });

  it('acceptance 9 of the core contracts: the marker of the input appears only in columns that end in _enc', async () => {
    const h = await start();
    const marker = 'MARKER-9-5eed';
    script = async (input, ctx) => {
      const echoed = await ctx.step('echo', async () => input.marker);
      await ctx.step('fail-once', async () => {
        throw new ZelkovaError('invalid_input', `bad ${input.marker}`);
      }).catch(() => null);
      return { echoed };
    };
    const id = await submit(h, 'scripted', { marker });
    await waitUntil(async () => (await status(h, id)) === 'succeeded');
    await h.logger.flush();

    const { rows: columns } = await h.pg.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
       where table_schema = 'public' and table_name in ('runs', 'logs') and column_name not like '%\\_enc'`,
    );
    for (const table of ['runs', 'logs']) {
      const names = columns.filter((c) => c.table_name === table).map((c) => `"${c.column_name}"`);
      const { rows } = await h.pg.query<{ t: string }>(`select row_to_json(r)::text as t from (select ${names.join(', ')} from ${table}) r`);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((r) => r.t.includes(marker))).toEqual([]);
    }
    expect(JSON.stringify(h.memory!.all())).not.toContain(marker);
  });

  it('checks the result against the output schema', async () => {
    @Workflow({
      name: 'typed',
      description: 'Returns a number.',
      input: z.object({}),
      output: z.number(),
      version: 1,
      permissions: ['reports:run'],
    })
    class Typed {
      async run(): Promise<unknown> {
        return 'not a number';
      }
    }
    const h = await start({ workflows: [Scripted, ScriptedHour, ...LANES, Typed] });
    const id = await submit(h, 'typed');
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect((await view(h, id)).error).toMatchObject({ code: 'internal', step: null });
  });
});

describe('the run timeout', () => {
  it('fails a run with timeout: 1h with timeout after 61 minutes of active time', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    let entered = false;
    let signal: AbortSignal | undefined;
    script = async (_input, ctx) =>
      ctx.step('long', async () => {
        entered = true;
        signal = ctx.signal;
        await new Promise(() => {});
      }, { timeout: '3h' });

    const id = await submit(h, 'scripted-hour');
    await waitUntil(() => entered);
    clock.advance(59 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await status(h, id)).toBe('running');

    clock.advance(2 * 60_000);
    await waitUntil(async () => (await status(h, id)) === 'failed');
    expect(signal!.aborted).toBe(true);
    const run = await view(h, id);
    expect(run.error).toMatchObject({ code: 'timeout', step: 'long' });
    const row = await h.runtime.records.read(id);
    expect(Number(row!.active_ms)).toBeGreaterThanOrEqual(60 * 60_000);
    // The run timeout is not retried.
    expect((await stepEntries(h, id)).map((e) => e.meta)).toEqual([{ attempt: 1, retry: false }]);
  });

  it('counts the active time across steps, and fails at the step boundary after the timeout', async () => {
    const clock = manualClock();
    const h = await start({ clock });
    const ran: string[] = [];
    script = async (_input, ctx) => {
      for (let i = 1; i <= 8; i += 1) {
        await ctx.step(`part-${i}`, async () => {
          ran.push(`part-${i}`);
          await clock.sleep(10 * 60_000);
          return i;
        }, { timeout: '1h' });
      }
      return 'all';
    };
    const id = await submit(h, 'scripted-hour');
    await drive(h, clock, id, 60_000);

    expect((await view(h, id)).error).toMatchObject({ code: 'timeout' });
    // Six parts of ten minutes reach the hour. No part after the hour starts.
    expect(ran.length).toBeLessThanOrEqual(7);
    expect(ran.length).toBeGreaterThanOrEqual(6);
  });
});

describe('the instance limit', () => {
  it('acceptance 27: with runtime.maxRunning: 2, at most two of three runs of three workflows are running at once', async () => {
    const h = await start({ settings: { maxRunning: 2 } });
    const releases: Array<() => void> = [];
    let inside = 0;
    let most = 0;
    script = async (_input, ctx) =>
      ctx.step('work', async () => {
        inside += 1;
        most = Math.max(most, inside);
        await new Promise<void>((resolve) => releases.push(resolve));
        inside -= 1;
        return null;
      });

    const ids: RunId[] = [];
    for (const name of ['lane-a', 'lane-b', 'lane-c']) ids.push(await submit(h, name));
    await waitUntil(() => releases.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const statuses = await Promise.all(ids.map((id) => status(h, id)));
    expect(statuses.filter((s) => s === 'running')).toHaveLength(2);
    expect(statuses.filter((s) => s === 'queued')).toHaveLength(1);

    releases.shift()!();
    await waitUntil(() => releases.length === 2);
    releases.splice(0).forEach((release) => release());
    await waitUntil(async () => (await Promise.all(ids.map((id) => status(h, id)))).every((s) => s === 'succeeded'));
    expect(most).toBe(2);
  });
});
