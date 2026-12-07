import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Context, DataContext, LlmClient, Operation, Tool, Workflow, ZelkovaError, fromOperation } from '../../src/index.js';
import type { WorkflowContext } from '../../src/index.js';
import { createData, defineAdapters, defineContexts } from '../../src/data/index.js';
import { runHooks } from '../../src/runtime/index.js';
import { restrictedError } from '../../src/llm/provider.js';
import { createTools, defineTools } from '../../src/tools/index.js';
import type { ModelAdapter } from '@zelkovajs/adapter-kit/contracts';

import { createTestingModule, fakeContext, scriptedLlm } from '../../src/testing/index.js';
import type { TestingModule } from '../../src/testing/index.js';

// SPECS.md, section "Tools, data contexts, and adapters", acceptance tests 12, 13 and 19,
// and section "LLM provider", acceptance tests 3 and 4. Each test uses scripted models.

// The documentation website imports this region: docs/site/concepts/restricted-contexts.md.
// #region restricted-context
@DataContext('crm', { restricted: { models: ['private'] } })
class CrmContext {
  @Operation({ input: z.object({ email: z.string() }), permissions: ['crm:read'] })
  async customerByEmail(input: { email: string }) {
    return { id: 'c1', email: input.email };
  }
}
// #endregion restricted-context

@DataContext('wide', { restricted: { models: ['private', 'eu'] } })
class WideContext {
  @Operation({ input: z.object({}), permissions: ['wide:read'] })
  async read() {
    return 'wide';
  }
}

@DataContext('narrow', { restricted: { models: ['eu'] } })
class NarrowContext {
  @Operation({ input: z.object({}), permissions: ['narrow:read'] })
  async read() {
    return 'narrow';
  }
}

@DataContext('hr', { restricted: { models: ['hr-model'] } })
class HrContext {
  @Operation({ input: z.object({}), permissions: ['hr:read'] })
  async read() {
    return 'hr';
  }
}

/** The restricted models that the tool `lookup_and_see` read after its operation returned. */
let seen: readonly string[] | null | undefined;

@Tool({ name: 'lookup_and_see', description: 'Finds a customer, then reads the restricted models of the run.', input: z.object({}), permissions: ['crm:read'], effect: 'read' })
class LookupAndSee {
  constructor(@Context('crm') private readonly crm: CrmContext) {}

  async handle() {
    const customer = await this.crm.customerByEmail({ email: 'acme@example.com' });
    seen = (await runHooks.restriction())?.models ?? null;
    return customer;
  }
}

const TOOLS = [
  fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
  fromOperation('wide.read', { name: 'read_wide', description: 'Reads the wide context' }),
  fromOperation('narrow.read', { name: 'read_narrow', description: 'Reads the narrow context' }),
  fromOperation('hr.read', { name: 'read_hr', description: 'Reads the hr context' }),
  LookupAndSee,
];

/** The body of the scripted workflow. Each test sets it. */
type Script = (ctx: WorkflowContext, llm: LlmClient) => Promise<unknown>;
let script: Script = async () => null;

@Workflow({ name: 'scripted', description: 'Runs the script of the test.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class Scripted {
  constructor(private readonly llm: LlmClient) {}

  run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return script(ctx, this.llm);
  }
}

const modules: TestingModule[] = [];

afterEach(async () => {
  for (const made of modules.splice(0)) await made.close();
  script = async () => null;
  seen = undefined;
});

async function testing(llm: Record<string, ModelAdapter> = {}): Promise<TestingModule> {
  const made = await createTestingModule({
    workflows: [Scripted],
    tools: TOOLS,
    contexts: { crm: CrmContext, wide: WideContext, narrow: NarrowContext, hr: HrContext },
    llm: { default: scriptedLlm([]), private: scriptedLlm([]), eu: scriptedLlm([]), 'hr-model': scriptedLlm([]), ...llm },
  });
  modules.push(made);
  return made;
}

/** The code, the message and the details of the error of `fn`. */
async function failure(fn: () => Promise<unknown>): Promise<{ code: string; message: string; details: unknown }> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof ZelkovaError) return { code: error.code, message: error.message, details: error.details };
    throw error;
  }
  throw new Error('The call did not fail.');
}

const ask = (llm: LlmClient, name: string, model: string) => llm.generate(name, { model, instructions: 'Summarize.', input: 'Acme' });

describe('a restricted data context', () => {
  it('Tools acceptance 12 and LLM acceptance 3: the restriction commits before the operation returns, and default is refused', async () => {
    const t = await testing();
    script = async (ctx, llm) => {
      await ctx.step('lookup', () => ctx.tools.call('lookup_and_see', {}));
      return failure(() => ask(llm, 'summary', 'default'));
    };

    const run = await t.start('scripted', {});

    expect(run.status).toBe('succeeded');
    expect(seen).toEqual(['private']);
    expect(run.restrictedModels).toEqual(['private']);
    expect(run.restrictedContexts).toEqual([{ name: 'crm', models: ['private'] }]);
    expect(run.result).toEqual({
      code: 'model_not_allowed',
      message: 'The run read the restricted data contexts "crm". They approve only these models: "private". They do not approve the model "default".',
      details: { reason: 'restricted', model: 'default', allowedModels: ['private'], contexts: ['crm'] },
    });
    expect(t.modelCalls(run)).toEqual([]);
  });

  it('lets the run use an approved model after the restricted read', async () => {
    const t = await testing({ private: scriptedLlm([{ text: 'Acme is c1.' }]) });
    script = async (ctx, llm) => {
      await ctx.step('lookup', () => ctx.tools.call('lookup_customer', { email: 'acme@example.com' }));
      return (await ask(llm, 'summary', 'private')).text;
    };

    const run = await t.start('scripted', {});

    expect(run.status).toBe('succeeded');
    expect(run.result).toBe('Acme is c1.');
  });

  it('applies the restriction of the real class to a fake context', async () => {
    const made = await createTestingModule({
      workflows: [Scripted],
      tools: [TOOLS[0]!],
      contexts: { crm: fakeContext(CrmContext, { customerByEmail: async (input: { email: string }) => ({ id: 'fake', email: input.email }) }) },
      llm: { default: scriptedLlm([]), private: scriptedLlm([]) },
    });
    modules.push(made);
    script = async (ctx, llm) => {
      await ctx.step('lookup', () => ctx.tools.call('lookup_customer', { email: 'acme@example.com' }));
      return failure(() => ask(llm, 'summary', 'default'));
    };

    const run = await made.start('scripted', {});

    expect(run.restrictedModels).toEqual(['private']);
    expect(run.result).toMatchObject({ code: 'model_not_allowed', details: { reason: 'restricted' } });
  });

  it('leaves restrictedModels and restrictedContexts null for a run that reads no restricted context', async () => {
    const t = await testing({ default: scriptedLlm([{ text: 'Hello.' }]) });
    script = async (_ctx, llm) => (await ask(llm, 'summary', 'default')).text;

    const run = await t.start('scripted', {});

    expect(run.status).toBe('succeeded');
    expect(run.restrictedModels).toBeNull();
    expect(run.restrictedContexts).toBeNull();
  });

  it('Tools acceptance 13: a run that touches contexts approving private and eu, and eu, may use only eu', async () => {
    const t = await testing();
    script = async (ctx) => {
      await ctx.step('wide', () => ctx.tools.call('read_wide', {}));
      await ctx.step('narrow', () => ctx.tools.call('read_narrow', {}));
      // A second read of the same context changes nothing.
      await ctx.step('wide-again', () => ctx.tools.call('read_wide', {}));
      return null;
    };

    const run = await t.start('scripted', {});

    expect(run.status).toBe('succeeded');
    expect(run.restrictedModels).toEqual(['eu']);
    // The second read of wide adds no entry.
    expect(run.restrictedContexts).toEqual([
      { name: 'wide', models: ['eu', 'private'] },
      { name: 'narrow', models: ['eu'] },
    ]);
  });

  it('empties the restricted models when the contexts do not overlap, and each later model call fails', async () => {
    const t = await testing();
    script = async (ctx, llm) => {
      await ctx.step('crm', () => ctx.tools.call('lookup_customer', { email: 'acme@example.com' }));
      await ctx.step('hr', () => ctx.tools.call('read_hr', {}));
      return [await failure(() => ask(llm, 'one', 'private')), await failure(() => ask(llm, 'two', 'hr-model'))];
    };

    const run = await t.start('scripted', {});

    expect(run.status).toBe('succeeded');
    expect(run.restrictedModels).toEqual([]);
    expect(run.restrictedContexts).toEqual([
      { name: 'crm', models: ['private'] },
      { name: 'hr', models: [] },
    ]);
    const message =
      'The run read the restricted data contexts "crm", "hr". No model is approved for all of them, so the run can use no model. ' +
      'The context "hr" removed the last approved model.';
    expect(run.result).toEqual([
      { code: 'model_not_allowed', message, details: { reason: 'restricted', model: 'private', allowedModels: [], contexts: ['crm', 'hr'] } },
      { code: 'model_not_allowed', message, details: { reason: 'restricted', model: 'hr-model', allowedModels: [], contexts: ['crm', 'hr'] } },
    ]);
  });

  it('Tools acceptance 19: the restriction stays when the step fails after the operation', async () => {
    const t = await testing();
    script = async (ctx) => {
      await ctx.step(
        'lookup',
        async () => {
          await ctx.tools.call('lookup_customer', { email: 'acme@example.com' });
          throw new ZelkovaError('non_retryable', 'The step fails after the operation.');
        },
        { retry: { attempts: 1 } },
      );
      return null;
    };

    const run = await t.start('scripted', {});

    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'non_retryable', step: 'lookup' });
    expect(run.restrictedModels).toEqual(['private']);
  });

  it('keeps the restriction across a restart of a waiting run, and replays a turn saved before the restricted read', async () => {
    const t = await testing({ default: scriptedLlm([{ text: 'Early.' }]), private: scriptedLlm([{ text: 'Late.' }]) });
    script = async (ctx, llm) => {
      const early = await ask(llm, 'early', 'default');
      await ctx.step('lookup', () => ctx.tools.call('lookup_customer', { email: 'acme@example.com' }));
      await ctx.waitForInput({ name: 'go', question: 'Go on?', schema: z.object({ go: z.boolean() }) });
      const refused = await failure(() => ask(llm, 'after', 'default'));
      const late = await ask(llm, 'late', 'private');
      return { early: early.text, refused: refused.code, late: late.text };
    };

    const run = await t.start('scripted', {});
    expect(run.status).toBe('waiting');
    expect(run.restrictedModels).toEqual(['private']);

    await run.restart();
    expect(run.status).toBe('waiting');
    expect(run.restrictedModels).toEqual(['private']);
    expect(run.restrictedContexts).toEqual([{ name: 'crm', models: ['private'] }]);

    await run.answer({ go: true });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ early: 'Early.', refused: 'model_not_allowed', late: 'Late.' });
    expect(run.restrictedModels).toEqual(['private']);
    expect(run.restrictedContexts).toEqual([{ name: 'crm', models: ['private'] }]);
  });
});

describe('restrictedError', () => {
  it('keeps the general message for a run that read its restricted contexts before runs.restricted_contexts existed', () => {
    const error = restrictedError('default', { models: ['private'], contexts: [] });
    expect(error.message).toBe('The run read a restricted data context that does not approve the model "default".');
    expect(error.details).toEqual({ reason: 'restricted', model: 'default', allowedModels: ['private'], contexts: [] });
  });
});

describe('a restricted context in the tool loop', () => {
  it('LLM acceptance 4: the first tool call reads crm, and the second turn on default is refused', async () => {
    const t = await testing({ default: scriptedLlm([{ toolCalls: [{ name: 'lookup_customer', input: { email: 'acme@example.com' } }] }, { text: 'Never.' }]) });
    script = async (_ctx, llm) =>
      failure(() => llm.generate('bill', { model: 'default', instructions: 'Find the customer.', input: 'acme@example.com', tools: ['lookup_customer'] }));

    const run = await t.start('scripted', {});

    expect(run.status).toBe('succeeded');
    expect(run.result).toMatchObject({ code: 'model_not_allowed', details: { reason: 'restricted', model: 'default' } });
    expect(run.restrictedModels).toEqual(['private']);
    // The model answered the first turn only.
    expect(t.modelCalls(run)).toHaveLength(1);
  });

  it('replays the saved turns of a tool loop on an approved model after a restart', async () => {
    const t = await testing({
      private: scriptedLlm([{ toolCalls: [{ name: 'lookup_customer', input: { email: 'acme@example.com' } }] }, { text: 'Acme is c1.' }]),
    });
    script = async (ctx, llm) => {
      const result = await llm.generate('bill', { model: 'private', instructions: 'Find the customer.', input: 'acme@example.com', tools: ['lookup_customer'] });
      await ctx.waitForInput({ name: 'go', question: 'Go on?', schema: z.object({ go: z.boolean() }) });
      return result.text;
    };

    const run = await t.start('scripted', {});
    expect(run.status).toBe('waiting');
    await run.restart();
    await run.answer({ go: true });

    expect(run.status).toBe('succeeded');
    expect(run.result).toBe('Acme is c1.');
    expect(t.modelCalls(run)).toHaveLength(2);
  });
});

describe('describe()', () => {
  it('returns the restriction of each context', () => {
    const contexts = defineContexts([CrmContext, WideContext, NarrowContext, HrContext], { adapters: defineAdapters({}), models: ['private', 'eu', 'hr-model'] });
    const tools = createTools({
      tools: defineTools(TOOLS, { contexts }),
      // describe() calls no operation, so it needs no access management.
      data: createData({ contexts, access: {} as never }),
      access: {} as never,
      hooks: runHooks,
      logger: { write() {} },
    });
    const described = tools.describe().contexts;
    expect(described.map((context) => [context.name, context.restrictedModels])).toEqual([
      ['crm', ['private']],
      ['wide', ['eu', 'private']],
      ['narrow', ['eu']],
      ['hr', ['hr-model']],
    ]);
  });
});
