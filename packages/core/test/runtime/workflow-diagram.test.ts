import { describe, expect, it } from 'vitest';

import type { WorkflowContext } from '../../src/runtime/index.js';
import { workflowDiagram } from '../../src/runtime/workflow-diagram.js';

type Run = (input: { a: boolean; b: number; items: number[] }, ctx: WorkflowContext) => Promise<unknown>;

const one = async () => 1;

/** Each arrow as one line, with the names of the sections. */
function arrows(run: Run): string[] {
  const { diagram, problems } = workflowDiagram(run);
  expect(problems).toEqual([]);
  const names = ['start', ...diagram!.sections, 'end'];
  return diagram!.arrows.map(({ from, to, when }) => `${names[from]} -> ${names[to]}${when === undefined ? '' : ` if ${when}`}`);
}

describe('workflowDiagram', () => {
  it('follows a straight path, and reads a method of a class', () => {
    class Report {
      readonly #title = 'x';
      async run(_input: unknown, ctx: WorkflowContext) {
        await ctx.section('Load', one);
        return ctx.section(`Save`, async () => this.#title);
      }
    }
    expect(workflowDiagram(Report.prototype.run)).toEqual({
      diagram: { sections: ['Load', 'Save'], arrows: [{ from: 0, to: 1 }, { from: 1, to: 2 }, { from: 2, to: 3 }] },
      problems: [],
    });
  });

  it('follows if, else, a conditional expression and an early return', () => {
    expect(
      arrows(async ({ a, b }, ctx) => {
        const x = a ? await ctx.section('A', one) : null;
        if (b === 1) await ctx.section('B', one);
        else if (b > 5) return null;
        if (!a) return x;
        return ctx.section('C', one);
      }),
    ).toEqual([
      'start -> A if a',
      'A -> B if b === 1',
      'start -> B if !a && b === 1',
      'B -> C if a',
      'A -> C if b !== 1 && b <= 5 && a',
      'start -> C if !a && b !== 1 && b <= 5 && a',
      'A -> end if b !== 1 && b > 5 || b !== 1 && b <= 5 && !a',
      'start -> end if !a && b !== 1',
      'B -> end if !a',
      'C -> end',
    ]);
  });

  it('gives no condition for a branch with no section and no exit', () => {
    expect(
      arrows(async ({ a, b, items }, ctx) => {
        let text = 'x';
        if (a) text = 'y';
        switch (b) {
          case 1:
            text = 'z';
            break;
        }
        for (const item of items) if (item === b) break;
        await ctx.section('A', async () => text);
      }),
    ).toEqual(['start -> A', 'A -> end']);
  });

  it('goes back in a loop, and leaves it at a break', () => {
    expect(
      arrows(async (_input, ctx) => {
        for (;;) {
          await ctx.section('Draft', one);
          const ok = await ctx.section('Review', one);
          if (ok) break;
        }
        await ctx.section('Save', one);
      }),
    ).toEqual(['start -> Draft', 'Draft -> Review', 'Review -> Draft if !ok', 'Review -> Save if ok', 'Save -> end']);
  });

  it('follows for...of, while, do...while and continue', () => {
    expect(
      arrows(async ({ items }, ctx) => {
        for (const item of items) {
          if (item === 0) continue;
          await ctx.section('Item', one);
        }
      }),
    ).toEqual(['start -> Item if item of items && item !== 0', 'Item -> Item if item of items && item !== 0', 'start -> end', 'Item -> end']);
    expect(
      arrows(async ({ b }, ctx) => {
        while (b < 3) await ctx.section('A', one);
        do await ctx.section('B', one);
        while (b < 9);
      }),
    ).toEqual(['start -> A if b < 3', 'A -> A if b < 3', 'start -> B if b >= 3', 'A -> B if b >= 3', 'B -> B if b < 9', 'B -> end if b >= 9']);
  });

  it('follows switch, with a case that falls through', () => {
    expect(
      arrows(async ({ b }, ctx) => {
        switch (b) {
          case 1:
            await ctx.section('One', one);
          // falls through
          case 2:
            await ctx.section('Two', one);
            break;
          default:
            await ctx.section('Other', one);
        }
      }),
    ).toEqual(['start -> One if b === 1', 'One -> Two', 'start -> Two if b === 2', 'start -> Other if default', 'Other -> end', 'Two -> end']);
  });

  it('goes to catch from each section of the try block', () => {
    expect(
      arrows(async (_input, ctx) => {
        await ctx.section('Load', one);
        try {
          await ctx.section('Send', one);
          await ctx.section('Check', one);
        } catch {
          await ctx.section('Report', one);
        }
      }),
    ).toEqual(['start -> Load', 'Load -> Send', 'Send -> Check', 'Send -> Report if error', 'Check -> Report if error', 'Check -> end', 'Report -> end']);
  });

  it('gives one box for one name in two places, and names a section in a condition', () => {
    expect(
      arrows(async ({ a }, ctx) => {
        if ((await ctx.section('Check', one)) === 1) await ctx.section('Save', one);
        else await ctx.section('Fix', one);
        if (a && (await ctx.section('Save', one))) return 1;
        return 2;
      }),
    ).toEqual(['start -> Check', "Check -> Save if await 'Check' === 1", "Check -> Fix if await 'Check' !== 1", 'Save -> Save if a', 'Fix -> Save if a', 'Save -> end', 'Fix -> end if !a']);
  });

  it('gives no diagram and no problem for code with no section', () => {
    expect(workflowDiagram(async (_input: unknown, ctx: WorkflowContext) => ctx.step('section', one))).toEqual({ problems: [] });
    expect(workflowDiagram(undefined)).toEqual({ problems: [] });
  });

  it('keeps the conditions short', () => {
    const { diagram } = workflowDiagram(async ({ items }: { items: string[] }, ctx: WorkflowContext) => {
      if (items.includes('a very long text that does not fit') || items.includes('a second very long text that does not fit')) await ctx.section('A', one);
    });
    expect(diagram!.arrows[0]!.when).toHaveLength(100);
    expect(diagram!.arrows[0]!.when).toMatch(/…$/);
  });

  const name = 'Load';
  it.each<[string, Run, string]>([
    ['a name in a variable', async (_, ctx) => ctx.section(name, one), 'needs a fixed name'],
    ['a calculated name', async ({ b }, ctx) => ctx.section(`Load ${b}`, one), 'needs a fixed name'],
    ['an empty name', async (_, ctx) => ctx.section('', one), 'needs a fixed name'],
    ['a name with a space at its end', async (_, ctx) => ctx.section('Load ', one), 'needs a fixed name'],
    ['a name with two lines', async (_, ctx) => ctx.section('a\nb', one), 'needs a fixed name'],
    ['a section in a section', async (_, ctx) => ctx.section('Load', () => ctx.section('Inner', one)), 'is in the section "Load"'],
    ['a section in a step', async (_, ctx) => ctx.step('load', () => ctx.section('Load', one)), 'is in a function inside run()'],
    ['a section in a callback', async ({ items }, ctx) => Promise.all(items.map(() => ctx.section('Load', one))), 'is in a function inside run()'],
    ['a section that is not a direct call', async (_, ctx) => { const section = ctx.section; return section('Load', one); }, 'is not a direct call'],
    ['a destructured context', async (_, { section }) => section('Load', one), 'destructured'],
    ['a section in finally', async (_, ctx) => { try { return 1; } finally { await ctx.section('Clean', one); } }, 'finally'],
  ])('names the problem of %s', (_, run, problem) => {
    const { diagram, problems } = workflowDiagram(run);
    expect(diagram).toBeUndefined();
    expect(problems.join()).toContain(problem);
  });
});
