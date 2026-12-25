import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

  it('follows &&, || and ?? before a section, also in an assignment', () => {
    expect(arrows(async ({ a }, ctx) => a && ctx.section('A', one))).toEqual(['start -> A if a', 'A -> end', 'start -> end if !a']);
    expect(arrows(async ({ a }, ctx) => a || ctx.section('A', one))).toEqual(['start -> A if !a', 'A -> end', 'start -> end if a']);
    expect(arrows(async ({ b }, ctx) => b ?? ctx.section('A', one))).toEqual(['start -> A if b == null', 'A -> end', 'start -> end if b != null']);
    const assigned = (when: string, otherwise: string) => [`start -> A if ${when}`, 'A -> end', `start -> end if ${otherwise}`];
    expect(arrows(async ({ b }, ctx) => { let v: number | undefined = b; v ??= await ctx.section('A', one); return v; })).toEqual(assigned('v == null', 'v != null'));
    expect(arrows(async ({ b }, ctx) => { let v: number | undefined = b; v ||= await ctx.section('A', one); return v; })).toEqual(assigned('!v', 'v'));
    expect(arrows(async ({ b }, ctx) => { let v: number | undefined = b; v &&= await ctx.section('A', one); return v; })).toEqual(assigned('v', '!v'));
  });

  it('keeps the two results of a condition apart, if a section is in the condition of a loop', () => {
    expect(
      arrows(async ({ b }, ctx) => {
        while (b < 3 && !(await ctx.section('Review', one))) await ctx.section('Fix', one);
      }),
    ).toEqual([
      'start -> Review if b < 3',
      "Review -> Fix if !(await 'Review')",
      'Fix -> Review if b < 3',
      'start -> end if b >= 3',
      "Review -> end if await 'Review'",
      'Fix -> end if b >= 3',
    ]);
    expect(
      arrows(async ({ a }, ctx) => {
        do await ctx.section('A', one);
        while (a && (await ctx.section('B', one)));
      }),
    ).toEqual(['start -> A', 'A -> B if a', "B -> A if await 'B'", 'A -> end if !a', "B -> end if !(await 'B')"]);
    expect(arrows(async ({ a }, ctx) => a && (await ctx.section('A', one)) && ctx.section('B', one))).toEqual([
      'start -> A if a',
      "A -> B if await 'A'",
      'B -> end',
      'start -> end if !a',
      "A -> end if !(await 'A')",
    ]);
  });

  it('keeps the parentheses that a condition needs', () => {
    const run = new Function('input', 'ctx', `
      if ((input.x ?? 0) > 3) return ctx.section('A', f);
      if ((input.a || input.b) === 'x') return ctx.section('B', f);
      (input.a ? 1 : null) ?? ctx.section('C', f);
      switch (input.a ?? 'x') { case 'y': ctx.section('D', f); }
    `);
    const text = JSON.stringify(workflowDiagram(run).diagram);
    for (const part of ['(input.x ?? 0) <= 3', "(input.a || input.b) !== 'x'", '(input.a ? 1 : null) == null', "(input.a ?? 'x') === 'y'"]) expect(text).toContain(part);
  });

  it('follows labels, for...in, throw and an error before the first section of a try block', () => {
    expect(
      arrows(async ({ items }, ctx) => {
        outer: for (const key in items) {
          for (;;) {
            await ctx.section('A', one);
            if (key === 'x') continue outer;
            if (key === 'y') break outer;
          }
        }
        block: {
          if (items.length === 0) break block;
          await ctx.section('B', one);
        }
      }),
    ).toEqual([
      'start -> A if key in items',
      "A -> A if key !== 'x' && key !== 'y' || key === 'x' && key in items",
      'start -> B if items.length !== 0',
      "A -> B if key === 'x' && items.length !== 0 || key !== 'x' && key === 'y' && items.length !== 0",
      'B -> end',
      'start -> end if items.length === 0',
      "A -> end if key === 'x' && items.length === 0 || key !== 'x' && key === 'y' && items.length === 0",
    ]);
    expect(
      arrows(async ({ a, items }, ctx) => {
        try {
          if (a) throw new Error('No.');
          const first = items[0];
          await ctx.section('A', async () => first);
        } catch {
          await ctx.section('B', one);
        }
      }),
    ).toEqual(['start -> A if !a', 'start -> B if error', 'A -> B if error', 'A -> end', 'B -> end']);
  });

  it('shows at most three alternatives, and no comment of a condition', () => {
    expect(
      arrows(async ({ b }, ctx) => {
        switch (b) {
          case 1:
          case 2:
          case 3:
          case 4:
            await ctx.section('A', one);
        }
      })[0],
    ).toBe('start -> A if b === 1 || b === 2 || …');
    const run = new Function('input', 'ctx', "if (input.a /* internal */ > 1) return ctx.section('A', f);");
    expect(workflowDiagram(run).diagram!.arrows[0]!.when).toBe('input.a > 1');
  });

  it('finds the sections of a variable that gets the context, and of a parameter with a default', () => {
    expect(arrows(async (_input, ctx) => { const c = ctx; await c.section('A', one); })).toEqual(['start -> A', 'A -> end']);
    expect(arrows(new Function('input', 'ctx', "let c; c = ctx; return c.section('A', f);") as Run)).toEqual(['start -> A', 'A -> end']);
    expect(arrows(async (_input, ctx = {} as WorkflowContext) => ctx.section('A', one))).toEqual(['start -> A', 'A -> end']);
    expect(arrows(async (_input, { step, ...rest }) => rest.section('A', () => step('a', one)))).toEqual(['start -> A', 'A -> end']);
  });

  it('reads a module with import.meta', async () => {
    // Vitest changes the source of a test, but not of a file in node_modules.
    const dir = await mkdtemp(join(tmpdir(), 'zelkova-diagram-'));
    try {
      await mkdir(join(dir, 'node_modules'));
      const file = join(dir, 'node_modules', 'run.mjs');
      await writeFile(file, "export class Report { async run(input, ctx) { return ctx.section('Load', async () => import.meta.url); } }\n");
      const { Report } = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as { Report: { prototype: { run: unknown } } };
      expect(String(Report.prototype.run)).toContain('import.meta');
      expect(workflowDiagram(Report.prototype.run).diagram?.sections).toEqual(['Load']);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('gives no problem for a workflow with no section that uses the word', () => {
    expect(
      workflowDiagram(async ({ items }: { items: string[] }, ctx: WorkflowContext) => {
        try {
          for (const section of items) await ctx.step(section, one);
        } finally {
          // eslint-disable-next-line no-unsafe-finally -- the reader must accept this code
          if (items.length > 5) throw new Error('Too many.');
        }
      }),
    ).toEqual({ problems: [] });
  });

  it('ignores a different value with the name of the context', () => {
    const rows = [{ section: 'x' }];
    expect(workflowDiagram(async (_input: unknown, ctx: WorkflowContext) => rows.map((ctx) => ctx.section).concat(await ctx.step('a', async () => 'y')))).toEqual({ problems: [] });
    expect(arrows(async (_input, ctx) => ctx.section('A', async () => rows.map((ctx) => ctx.section)))).toEqual(['start -> A', 'A -> end']);
  });

  it('gives a problem for a source that it cannot read', () => {
    class Report {
      // @ts-expect-error -- JavaScript accepts it in a field, but the parser reads the function alone.
      run = async (_input: unknown, ctx: WorkflowContext) => ctx.section('Load', async () => new.target);
    }
    expect(workflowDiagram(new Report().run).problems).toEqual([expect.stringContaining('cannot read the source')]);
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
    ['a context that a variable destructures', async (_, ctx) => { const { section } = ctx; return section('Load', one); }, 'destructured'],
    ['a context that a quoted key destructures', async (_, ctx) => { const { 'section': s } = ctx; return s('Load', one); }, 'destructured'],
    ['a section in a case', async ({ b }, ctx) => { switch (b) { case await ctx.section('Load', one): return 1; } return 2; }, 'cannot show'],
    // eslint-disable-next-line no-unsafe-finally -- the reader must refuse this code
    ['an exit in finally', async ({ a }, ctx) => { await ctx.section('Load', one); try { await one(); } finally { if (a) throw new Error('No.'); } }, 'finally'],
    ['a section in finally', async (_, ctx) => { try { return 1; } finally { await ctx.section('Clean', one); } }, 'finally'],
  ])('names the problem of %s', (_, run, problem) => {
    const { diagram, problems } = workflowDiagram(run);
    expect(diagram).toBeUndefined();
    expect(problems.join()).toContain(problem);
  });
});
