import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { DataContext, DataSource, LlmClient, Operation, StartupError, Workflow, ZelkovaError, fromOperation } from '../../src/index.js';
import type { DataAdapterClient, RunId, WorkflowContext } from '../../src/index.js';

import { createTestingModule, failTimes, fakeContext, scriptedLlm, VITEST_METADATA_HINT } from '../../src/testing/index.js';
import type { TestingModule, TestingOptions } from '../../src/testing/index.js';

@DataContext('crm')
class CrmContext {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  @Operation({ input: z.object({ month: z.string() }), permissions: ['crm:read'] })
  salesByMonth(input: { month: string }) {
    return this.db.execute('salesByMonth', input);
  }

  @Operation({ input: z.object({ id: z.string() }), permissions: ['crm:read'] })
  customer(input: { id: string }) {
    return this.db.execute('customer', input);
  }
}

const tools = [
  fromOperation('crm.salesByMonth', { name: 'sales_by_month', description: 'Sales for one month' }),
  fromOperation('crm.customer', { name: 'customer', description: 'One customer' }),
];

@Workflow({
  name: 'monthly-sales-report',
  description: 'Drafts the sales report.',
  input: z.object({ month: z.string() }),
  version: 1,
  permissions: ['reports:run'],
})
class MonthlySalesReport {
  async run(input: { month: string }, ctx: WorkflowContext): Promise<unknown> {
    const rows = await ctx.step('load-sales', () => ctx.tools.call('sales_by_month', { month: input.month }));
    return { rows };
  }
}

const modules: TestingModule[] = [];

async function testing(options: Partial<TestingOptions> & Pick<TestingOptions, 'workflows'>): Promise<TestingModule> {
  const made = await createTestingModule({ tools: options.contexts !== undefined ? tools : [], ...options });
  modules.push(made);
  return made;
}

afterEach(async () => {
  for (const made of modules.splice(0)) await made.close();
});

describe('the testing module', () => {
  it('acceptance 2: a caller without crm:read gets permission_denied, and the fake body never ran', async () => {
    let calls = 0;
    const t = await testing({
      workflows: [MonthlySalesReport],
      contexts: { crm: fakeContext(CrmContext, { salesByMonth: async () => ((calls += 1), [{ total: 1 }]) }) },
    });

    const run = await t.start('monthly-sales-report', { month: '2026-10' }, { as: { permissions: ['reports:run'] } });

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('permission_denied');
    expect(run.error?.step).toBe('load-sales');
    expect(calls).toBe(0);
    expect(t.toolCalls(run)).toEqual([{ tool: 'sales_by_month', input: { month: '2026-10' }, byModel: false, outcome: 'permission_denied' }]);
    const denied = await t.logs({ kind: ['access.denied'] });
    expect(denied).toHaveLength(1);
    expect(denied[0]?.data).toEqual({ missing: ['crm:read'] });
  });

  it('acceptance 3: failTimes(2, source_unavailable) retries, and start returns with the run succeeded', async () => {
    const t = await testing({
      workflows: [MonthlySalesReport],
      contexts: { crm: fakeContext(CrmContext, { salesByMonth: failTimes(2, 'source_unavailable', async () => [{ total: 7 }]) }) },
    });
    const before = t.clock.now().getTime();

    const run = await t.start('monthly-sales-report', { month: '2026-10' });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ rows: [{ total: 7 }] });
    expect(t.stepCalls(run)).toEqual([{ step: 'load-sales', calls: 3 }]);
    // The module moved the clock past both backoffs: 1s and 2s, with no jitter.
    expect(t.clock.now().getTime() - before).toBe(3_000);
    const steps = await t.logs({ kind: ['step'], run });
    expect(steps.map((entry) => entry.outcome)).toEqual(['error', 'error', 'ok']);
  });

  it('acceptance 4: run.restart() during the third step runs the first two steps once each', async () => {
    const holder: { t?: TestingModule } = {};
    let third = 0;

    @Workflow({ name: 'three-steps', description: 'Three steps.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class ThreeSteps {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        const a = await ctx.step('one', async () => 1);
        const b = await ctx.step('two', async () => 2);
        const c = await ctx.step('three', async () => {
          third += 1;
          if (third === 1) await holder.t!.run(ctx.runId).restart();
          return 3;
        });
        return a + b + c;
      }
    }
    const t = (holder.t = await testing({ workflows: [ThreeSteps] }));

    const run = await t.start('three-steps', {});

    expect(run.status).toBe('succeeded');
    expect(run.result).toBe(6);
    expect(t.stepCalls(run)).toEqual([
      { step: 'one', calls: 1 },
      { step: 'two', calls: 1 },
      { step: 'three', calls: 2 },
    ]);
  });

  it("acceptance 5: clock.advance('3d') times out a wait with timeout: '3d' and no default, and the run fails with timeout", async () => {
    @Workflow({ name: 'approval', description: 'Waits for an approval.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class Approval {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        return ctx.waitForInput({ question: 'Approve the report?', schema: z.boolean(), timeout: '3d' });
      }
    }
    const t = await testing({ workflows: [Approval] });

    const run = await t.start('approval', {});
    expect(run.status).toBe('waiting');
    await t.clock.advance('2d');
    expect(run.status).toBe('waiting');

    await t.clock.advance('1d');
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('timeout');
  });

  it('acceptance 7: a scripted model with two turns fails the third call with internal', async () => {
    @Workflow({ name: 'three-calls', description: 'Three model calls.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class ThreeCalls {
      constructor(private readonly llm: LlmClient) {}

      async run(): Promise<unknown> {
        const texts: string[] = [];
        for (const name of ['first', 'second', 'third']) {
          texts.push((await this.llm.generate(name, { instructions: 'Answer.', input: name })).text);
        }
        return texts;
      }
    }
    const t = await testing({ workflows: [ThreeCalls], llm: scriptedLlm([{ text: 'one' }, { text: 'two' }]) });

    const run = await t.start('three-calls', {});

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('internal');
    expect(run.error?.step).toBe('third/turn-1');
    expect(run.error?.message).toContain('"third/turn-1"');
    expect(t.modelCalls(run).map((call) => call.request.messages[0]?.content)).toEqual([
      [{ type: 'text', text: 'first' }],
      [{ type: 'text', text: 'second' }],
      [{ type: 'text', text: 'third' }],
    ]);
    const models = await t.logs({ kind: ['model.call'], run });
    expect(models.map((entry) => entry.usage?.inputTokens ?? null)).toEqual([0, 0, null]);
  });

  it('acceptance 9: two modules in one file have their own database and clock', async () => {
    const make = () =>
      testing({
        workflows: [MonthlySalesReport],
        contexts: { crm: fakeContext(CrmContext, { salesByMonth: async (input: { month: string }) => [input.month] }) },
      });
    const [a, b] = await Promise.all([make(), make()]);

    const [runA, runB] = await Promise.all([
      a.start('monthly-sales-report', { month: 'a' }),
      b.start('monthly-sales-report', { month: 'b' }),
    ]);

    expect(runA.result).toEqual({ rows: ['a'] });
    expect(runB.result).toEqual({ rows: ['b'] });
    const runsOf = async (t: TestingModule) =>
      new Set((await t.logs({ kind: ['run.state'] })).map((entry) => entry.runId));
    expect(await runsOf(a)).toEqual(new Set([runA.id]));
    expect(await runsOf(b)).toEqual(new Set([runB.id]));
    expect(a.stepCalls()).toEqual([{ step: 'load-sales', calls: 1 }]);
    expect(b.toolCalls()).toEqual([{ tool: 'sales_by_month', input: { month: 'b' }, byModel: false, outcome: 'ok' }]);

    const before = b.clock.now().getTime();
    await a.clock.advance('1h');
    expect(b.clock.now().getTime()).toBe(before);
  });
});

describe('the parts of the testing module', () => {
  it('fails an operation that the fake does not define with internal, and names the operation', async () => {
    @Workflow({ name: 'customer', description: 'Reads a customer.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class Customer {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        return ctx.step('read', () => ctx.tools.call('customer', { id: 'c1' }), { retry: { attempts: 1 } });
      }
    }
    const t = await testing({ workflows: [Customer], contexts: { crm: fakeContext(CrmContext, {}) } });

    const run = await t.start('customer', {});

    expect(run.error?.code).toBe('internal');
    expect(run.error?.message).toContain('crm.customer');
  });

  it('refuses a fake body that names no operation of the class', () => {
    expect(() => fakeContext(CrmContext, { other: async () => 1 } as never)).toThrow(ZelkovaError);
  });

  it('fires a timer only when the test advances the clock', async () => {
    @Workflow({ name: 'slow', description: 'A slow step.', input: z.object({}), version: 1, permissions: ['reports:run'] })
    class Slow {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        return ctx.step(
          'wait-for-abort',
          () =>
            new Promise((_, reject) => {
              // Read the signal here: outside the step, ctx.signal is the signal of the run.
              const signal = ctx.signal;
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
          { timeout: '1m', retry: { attempts: 1 } },
        );
      }
    }
    const t = await testing({ workflows: [Slow] });
    let started!: Promise<unknown>;
    // The step waits for its timeout, which only `clock.advance` can bring.
    const run = await Promise.race([
      (started = t.start('slow', {})),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 500)),
    ]);
    expect(run).toBe('waiting');
    await t.clock.advance('1m');
    const done = (await started) as Awaited<ReturnType<TestingModule['start']>>;
    expect(done.status).toBe('failed');
    expect(done.error?.code).toBe('timeout');
  });

  it('fails start within a few seconds when a step waits on a promise outside Zelkova', async () => {
    let runId: RunId | undefined;
    @Workflow({ name: 'outside', description: 'Waits on a promise that never resolves.', input: z.object({}), version: 1, permissions: [] })
    class Outside {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        runId = ctx.runId;
        await ctx.step('first', async () => 1);
        return ctx.step('call-the-network', () => new Promise(() => {}));
      }
    }
    const t = await testing({ workflows: [Outside] });
    const began = performance.now();
    const error = await t.start('outside', {}).catch((e: unknown) => e);
    const waited = performance.now() - began;
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).message).toContain('"call-the-network"');
    expect((error as ZelkovaError).message).not.toContain('"first"');
    expect((error as ZelkovaError).message).toContain(runId!);
    expect((error as ZelkovaError).details).toEqual({ runs: [{ runId, steps: ['call-the-network'] }] });
    // The default limit is 2 seconds, shorter than the default test timeout of Vitest.
    expect(waited).toBeGreaterThanOrEqual(1900);
    expect(waited).toBeLessThan(4500);
  });

  it('names no step when the workflow code waits outside a step, drives other runs after a stall, and closes', async () => {
    @Workflow({ name: 'outside-step', description: 'Waits outside a step.', input: z.object({}), version: 1, permissions: [] })
    class OutsideStep {
      async run(): Promise<unknown> {
        await new Promise<never>(() => {});
        return null;
      }
    }
    @Workflow({ name: 'quick', description: 'Ends at once.', input: z.object({}), version: 1, permissions: [] })
    class Quick {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        return ctx.step('done', async () => 'ok');
      }
    }
    const t = await testing({ workflows: [OutsideStep, Quick], stallTimeout: '200ms' });
    await expect(t.start('outside-step', {})).rejects.toThrow(/outside a step made no progress for 200 ms/);
    // The stalled run does not block the drive of a new run.
    const quick = await t.start('quick', {});
    expect(quick.status).toBe('succeeded');
    expect(quick.result).toBe('ok');

    // Issue 129: the run never ends, and close still returns after stallTimeout.
    const before = Date.now();
    await t.close();
    expect(Date.now() - before).toBeLessThan(2000);
  });

  it('refuses a stallTimeout that is not a duration', async () => {
    await expect(createTestingModule({ workflows: [MonthlySalesReport], tools: [], stallTimeout: 'soon' as never })).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('gives a test caller exactly its permissions, through any via', async () => {
    const t = await testing({
      workflows: [MonthlySalesReport],
      contexts: { crm: fakeContext(CrmContext, { salesByMonth: async () => [] }) },
    });
    await expect(t.start('monthly-sales-report', { month: 'x' }, { as: { permissions: [] } })).rejects.toMatchObject({
      code: 'permission_denied',
    });
    const service = await t.start(
      'monthly-sales-report',
      { month: 'x' },
      { as: { permissions: ['reports:run', 'crm:read'], via: 'service-credentials', name: 'ci' } },
    );
    expect(service.status).toBe('succeeded');
    await expect(
      t.start('monthly-sales-report', { month: 'x' }, { as: { permissions: ['reports:run'], via: 'service-credentials', name: 'ci' } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('runs the real startup checks on the roles when the test gives them', async () => {
    await expect(
      createTestingModule({ workflows: [MonthlySalesReport], tools, contexts: { crm: fakeContext(CrmContext, {}) }, roles: { analyst: ['crm:raed'] } }),
    ).rejects.toBeInstanceOf(StartupError);
  });

  it('fails at once and names the settings when decorator metadata is missing', async () => {
    class NoMetadata {
      constructor(readonly dependency: unknown) {}
      async run(): Promise<unknown> {
        return null;
      }
    }
    // A call of the decorator, not the @ syntax, so SWC records no metadata.
    Workflow({ name: 'no-metadata', description: 'No metadata.', input: z.object({}), version: 1, permissions: [] })(NoMetadata);
    const error = await createTestingModule({ workflows: [NoMetadata], tools: [] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).message).toContain('emitDecoratorMetadata');
    expect((error as StartupError).message).toContain(VITEST_METADATA_HINT);
  });

  it('creates a schedule, and clock.advance fires it as the default caller', async () => {
    @Workflow({ name: 'hourly-ping', description: 'Pings.', input: z.object({ to: z.string() }), version: 1, permissions: ['ping:run'] })
    class HourlyPing {
      async run(input: { to: string }, ctx: WorkflowContext): Promise<unknown> {
        return ctx.step('ping', async () => `pong ${input.to}`);
      }
    }
    const t = await testing({ workflows: [HourlyPing] });

    // #region create-schedule
    const schedule = await t.schedules.create({ name: 'hourly', workflow: 'hourly-ping', input: { to: 'ops' }, when: { cron: '0 * * * *' } });
    expect(await t.logs({ kind: ['request'] })).toEqual([]);

    await t.clock.advance('1h');

    const requests = await t.logs({ kind: ['request'] });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.meta).toMatchObject({ trigger: 'schedule', via: 'schedule', scheduleId: schedule.id });
    expect(requests[0]?.accountId).toBe(schedule.runAs);
    const run = t.run(requests[0]!.runId!);
    expect(run.status).toBe('succeeded');
    expect(run.result).toBe('pong ops');
    // #endregion create-schedule
  });

  it('refuses a schedule whose runAs may not start the workflow', async () => {
    const t = await testing({ workflows: [MonthlySalesReport] });
    const error = await t.schedules
      .create({ name: 'nightly', workflow: 'monthly-sales-report', input: { month: '2026-10' }, when: { cron: '0 0 * * *' }, runAs: { permissions: [] } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('permission_denied');
    expect((error as ZelkovaError).details).toMatchObject({ field: 'runAs' });
  });

  it('closes a module with an unfinished run', async () => {
    let run: RunId | undefined;
    @Workflow({ name: 'retry-forever', description: 'Fails.', input: z.object({}), version: 1, permissions: [] })
    class Fails {
      async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
        run = ctx.runId;
        return ctx.step('fail', () => new Promise(() => {}), { timeout: '1h' });
      }
    }
    const t = await createTestingModule({ workflows: [Fails], tools: [] });
    const pending = t.start('retry-forever', {});
    pending.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(run).toBeDefined();
    await t.close();
  });
});
