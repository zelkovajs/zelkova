import { parse } from 'acorn';
import type { AnyNode, CallExpression, Comment, Expression, Function as FunctionNode, Pattern } from 'acorn';

import type { WorkflowDiagram } from '../contracts/index.js';

/** The name of a section: one line of 1 to 100 characters, with no space at its ends. The API shows it as plain text. */
const SECTION_NAME = /^\S(?:.{0,98}\S)?$/u;

/**
 * The condition of a path: `null` is always, and a list holds the alternatives. A long
 * list or a long text ends with `…`, so a complex workflow gives a small diagram.
 */
type Condition = readonly string[] | null;

/** The places that the run can be at, each with the condition since that place. 0 is the start. */
type Places = ReadonlyMap<number, Condition>;

const NOWHERE: Places = new Map();
const MAX_TEXT = 100;
const MAX_ALTERNATIVES = 3;
const OPPOSITE: Record<string, string> = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };

const cut = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);

function both(condition: Condition, text: string | null): Condition {
  if (text === null) return condition;
  return condition === null ? [cut(text)] : condition.map((other) => (other.split(' && ').includes(text) ? other : cut(`${other} && ${text}`)));
}

const when = (places: Places, text: string | null): Places => new Map([...places].map(([place, condition]) => [place, both(condition, text)]));

/** A statement that `break` or `continue` can name. A `switch` and a labelled block take no `continue`. */
interface Target {
  label: string | undefined;
  loop: boolean;
  plain: boolean;
  breaks: Places;
  continues: Places;
  /** How often the code goes to this target. */
  exits: number;
}

/**
 * Follows the code of `run()` in the order of its execution, and records each section and
 * each arrow. It executes nothing. Each section that it cannot place is a problem.
 */
class Reader {
  readonly sections: string[] = [];
  readonly arrows = new Map<string, { from: number; to: number; condition: Condition }>();
  readonly problems: string[] = [];
  returns: Places = NOWHERE;
  /** Counts the sections and the exits. A branch without one of them does not change the path. */
  private changes = 0;
  private readonly targets: Target[] = [];
  /** Each condition of an `if` with its opposite. */
  private readonly opposites = new Map<string, string>();
  /** The places where the code of the open `try` can fail. */
  private failures: Places | null = null;

  /** The variables that hold the context: the parameter of `run()`, and each variable that gets it. */
  private readonly contexts = new Set<string>();
  /** Each `ctx.section` in the code that the reader did not follow yet. */
  private readonly unread = new Set<AnyNode>();

  constructor(
    private readonly source: string,
    private readonly comments: readonly Comment[],
  ) {}

  /** Records that a pattern gets the context: a parameter, or a variable such as `const c = ctx`. */
  bindContext(pattern: Pattern | undefined): void {
    if (pattern?.type === 'AssignmentPattern') this.bindContext(pattern.left);
    else if (pattern?.type === 'Identifier') this.contexts.add(pattern.name);
    else if (pattern?.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') this.bindContext(property.argument);
        else if (this.keyName(property.key, property.computed) === 'section') this.problems.push('`section` comes from a destructured context. Call `ctx.section` directly in run().');
      }
    }
  }

  /** True if the code uses `ctx.section`. It also finds each variable that gets the context. */
  usesSections(node: AnyNode): boolean {
    if (this.hidesContext(node)) return false;
    if (node.type === 'VariableDeclarator' && node.init && this.isCtx(node.init)) this.bindContext(node.id);
    if (node.type === 'AssignmentExpression' && this.isCtx(node.right)) this.bindContext(node.left);
    if (node.type === 'MemberExpression' && this.isCtx(node.object) && this.memberName(node) === 'section') this.unread.add(node);
    for (const child of childrenOf(node)) this.usesSections(child);
    return this.unread.size > 0 || this.problems.length > 0;
  }

  /** True for a function with a parameter that has the name of the context. In it, the name is a different value. */
  private hidesContext(node: AnyNode): boolean {
    return 'params' in node && node.params.some((param) => this.isCtx(param));
  }

  /** Follows the body of `run()` to its end. Then no section can be left. */
  read(body: AnyNode): Places {
    const end = this.join(this.walk(body, new Map([[0, null]])), this.returns);
    if (this.problems.length === 0) for (const node of this.unread) this.problems.push(`${this.quote(node)} is at a place that the diagram cannot show. Put it in a statement of its own.`);
    return end;
  }

  private either(a: Condition, b: Condition): Condition {
    if (a === null || b === null) return null;
    const all = [...new Set([...a, ...b])];
    // `x && a || x && !a` is `x`. Two exits, such as `if (a) return 1; return 2;`, give this form.
    for (const [index, one] of all.entries()) {
      const parts = one.split(' && ');
      for (const [at, part] of parts.entries()) {
        const other = all.indexOf(parts.with(at, this.opposites.get(part) ?? '').join(' && '));
        if (other <= index) continue;
        const rest = parts.toSpliced(at, 1);
        return rest.length === 0 ? null : this.either(all.filter((_, position) => position !== index && position !== other), [rest.join(' && ')]);
      }
    }
    return all.length > MAX_ALTERNATIVES ? [...all.slice(0, MAX_ALTERNATIVES - 1), '…'] : all;
  }

  join(...all: Places[]): Places {
    const places = new Map<number, Condition>();
    for (const [place, condition] of all.flatMap((some) => [...some])) {
      places.set(place, places.has(place) ? this.either(places.get(place)!, condition) : condition);
    }
    return places;
  }

  private goTo(places: Places, to: number): void {
    for (const [from, condition] of places) {
      const key = `${from}-${to}`;
      const arrow = this.arrows.get(key);
      if (arrow === undefined) this.arrows.set(key, { from, to, condition });
      else arrow.condition = this.either(arrow.condition, condition);
    }
  }

  private canFail(places: Places): void {
    if (this.failures !== null) this.failures = this.join(this.failures, when(places, 'error'));
  }

  private isCtx(node: AnyNode): boolean {
    return node.type === 'Identifier' && this.contexts.has(node.name);
  }

  private isSection(node: AnyNode): boolean {
    return node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && this.isCtx(node.callee.object) && this.memberName(node.callee) === 'section';
  }

  private memberName(node: AnyNode): string | undefined {
    return node.type === 'MemberExpression' ? this.keyName(node.property, node.computed) : undefined;
  }

  private keyName(key: AnyNode, computed: boolean): string | undefined {
    if (key.type === 'Identifier') return computed ? undefined : key.name;
    return key.type === 'Literal' && typeof key.value === 'string' ? key.value : undefined;
  }

  /** The code between two positions, without its comments. */
  private slice(start: number, end: number): string {
    let text = '';
    let at = start;
    for (const comment of this.comments.filter((one) => one.start >= start && one.end <= end)) {
      text += this.source.slice(at, comment.start);
      at = comment.end;
    }
    return text + this.source.slice(at, end);
  }

  /** The code of a condition on one line. The name of a section replaces its call. */
  private text(node: AnyNode): string {
    let text = '';
    let at = node.start;
    const visit = (child: AnyNode): void => {
      if (this.isSection(child)) {
        text += this.slice(at, child.start) + `'${this.nameOf(child as CallExpression) ?? '…'}'`;
        at = child.end;
      } else for (const next of childrenOf(child)) visit(next);
    };
    visit(node);
    return (text + this.slice(at, node.end)).replace(/\s+/g, ' ').trim();
  }

  /** The code of a value before or after an operator. */
  private operand(node: AnyNode): string {
    const loose = ['LogicalExpression', 'ConditionalExpression', 'AssignmentExpression', 'SequenceExpression', 'ArrowFunctionExpression'].includes(node.type);
    const compares = node.type === 'BinaryExpression' && !['+', '-', '*', '/', '%', '**'].includes(node.operator);
    return loose || compares ? `(${this.text(node)})` : this.text(node);
  }

  private yes(node: Expression): string | null {
    if (node.type === 'Literal') return node.value ? null : 'false';
    if (node.type === 'LogicalExpression' && node.operator === '&&') return [this.yes(node.left), this.yes(node.right)].filter((part) => part !== null).join(' && ') || null;
    const simple = !['LogicalExpression', 'ConditionalExpression', 'AssignmentExpression', 'SequenceExpression'].includes(node.type);
    return simple ? this.text(node) : `(${this.text(node)})`;
  }

  private no(node: Expression): string {
    if (node.type === 'UnaryExpression' && node.operator === '!') return this.yes(node.argument) ?? 'true';
    if (node.type === 'BinaryExpression' && node.operator in OPPOSITE) return `${this.operand(node.left)} ${OPPOSITE[node.operator]!} ${this.operand(node.right)}`;
    const simple = ['Identifier', 'MemberExpression', 'CallExpression', 'Literal'].includes(node.type);
    return simple ? `!${this.text(node)}` : `!(${this.text(node)})`;
  }

  /** The name of a section, if the code gives a fixed text. */
  private nameOf(call: CallExpression): string | undefined {
    const name = call.arguments[0];
    if (name?.type === 'Literal' && typeof name.value === 'string') return name.value;
    return name?.type === 'TemplateLiteral' && name.expressions.length === 0 ? (name.quasis[0]!.value.cooked ?? undefined) : undefined;
  }

  private section(call: CallExpression, places: Places): Places {
    this.unread.delete(call.callee);
    this.changes += 1;
    const name = this.nameOf(call);
    if (name === undefined || !SECTION_NAME.test(name)) {
      this.problems.push(`${this.quote(call)} needs a fixed name: a text of one line with 1 to 100 characters, and no space at its start or end.`);
      return places;
    }
    for (const argument of call.arguments.slice(1)) this.otherFunction(argument, `is in the section "${name}". A section cannot hold a section.`);
    if (!this.sections.includes(name)) this.sections.push(name);
    const place = this.sections.indexOf(name) + 1;
    this.goTo(places, place);
    const after: Places = new Map([[place, null]]);
    this.canFail(after);
    return after;
  }

  /** The start of a call, for an error message. */
  private quote(node: AnyNode): string {
    const text = this.slice(node.start, node.end).replace(/\s+/g, ' ');
    return `\`${text.length > 40 ? `${text.slice(0, 40)}…` : text}\``;
  }

  /** The reader does not know when a function in `run()` executes, so no section can be in it. */
  private otherFunction(node: AnyNode, problem = 'is in a function inside run(). Put it directly in run().'): void {
    if (this.hidesContext(node)) return;
    if (node.type === 'MemberExpression' && this.isCtx(node.object) && this.memberName(node) === 'section') this.problems.push(`${this.quote(node)} ${problem}`);
    for (const child of childrenOf(node)) this.otherFunction(child, problem);
  }

  private holdsSection(node: AnyNode): boolean {
    return this.isSection(node) || childrenOf(node).some((child) => this.holdsSection(child));
  }

  /** Follows a condition, and gives the places where it is true and where it is false. */
  private test(node: Expression, places: Places): [yes: Places, no: Places] {
    // `a && (await ctx.section(...))` does not start the section if `a` is false.
    if (node.type === 'LogicalExpression' && node.operator !== '??' && (this.holdsSection(node.right) || (node.left.type === 'LogicalExpression' && this.holdsSection(node.left)))) {
      const [yes, no] = this.test(node.left, places);
      const [then, otherwise] = this.test(node.right, node.operator === '&&' ? yes : no);
      return node.operator === '&&' ? [then, this.join(no, otherwise)] : [this.join(yes, then), otherwise];
    }
    if (node.type === 'UnaryExpression' && node.operator === '!') {
      const [yes, no] = this.test(node.argument, places);
      return [no, yes];
    }
    const after = this.walk(node, places);
    const [yes, no] = [this.yes(node), this.no(node)];
    if (yes !== null) this.opposites.set(cut(yes), cut(no)).set(cut(no), cut(yes));
    return [when(after, yes), when(after, no)];
  }

  /** Follows `left && right`, or `left &&= right`, if a section is in the right part. */
  private shortCircuit(left: AnyNode, right: AnyNode, operator: string, places: Places): Places {
    if (!this.holdsSection(right)) return this.walk(right, this.walk(left, places));
    if (operator === '??') {
      const from = this.walk(left, places);
      return this.join(this.walk(right, when(from, `${this.operand(left)} == null`)), when(from, `${this.operand(left)} != null`));
    }
    const [yes, no] = this.test(left as Expression, places);
    return operator === '&&' ? this.join(this.walk(right, yes), no) : this.join(this.walk(right, no), yes);
  }

  /** True if a statement holds no section and no exit to a place outside it. Its own `break` does not change the path. */
  private unchanged(before: number, target: Target): boolean {
    if (this.changes - before !== target.exits) return false;
    this.changes = before;
    return true;
  }

  private loop(places: Places, label: string | undefined, options: { test?: Expression | null; each?: string; body: AnyNode; update?: AnyNode | null; bodyFirst?: boolean }): Places {
    const before = this.changes;
    const { test, each, body, update, bodyFirst } = options;
    const target: Target = { label, loop: true, plain: true, breaks: NOWHERE, continues: NOWHERE, exits: 0 };
    // `for (;;)` and `while (true)` end only with a `break` or a `return`.
    const endless = each === undefined && (!test || (test.type === 'Literal' && Boolean(test.value)));
    /** The places that go into the body, and the places that leave the loop. */
    const decide = (from: Places): [enter: Places, leave: Places] => {
      const [yes, no] = test ? this.test(test, from) : [when(from, each ?? null), from];
      return [yes, endless ? NOWHERE : no];
    };
    const pass = (from: Places): Places => {
      this.targets.push(target);
      const end = this.walk(body, from);
      this.targets.pop();
      return update ? this.walk(update, this.join(end, target.continues)) : this.join(end, target.continues);
    };
    const [first, skip] = bodyFirst ? [places, NOWHERE] : decide(places);
    const [once, leaveOnce] = decide(pass(first));
    if (this.unchanged(before, target)) return places;
    // The second pass draws the arrows back. A pass that reached no section does not change the place.
    const [, leaveAgain] = decide(pass(new Map([...once].filter(([place]) => !places.has(place) || this.arrows.has(`${place}-${place}`)))));
    return this.join(skip, leaveOnce, leaveAgain, target.breaks);
  }

  private exit(node: AnyNode & { type: 'BreakStatement' | 'ContinueStatement' }, places: Places): Places {
    this.changes += 1;
    const next = node.type === 'ContinueStatement';
    const target = this.targets.findLast((one) => (node.label ? one.label === node.label.name : one.plain) && (!next || one.loop));
    if (target === undefined) return NOWHERE;
    target.exits += 1;
    if (next) target.continues = this.join(target.continues, places);
    else target.breaks = this.join(target.breaks, places);
    return NOWHERE;
  }

  private tryStatement(node: AnyNode & { type: 'TryStatement' }, places: Places): Places {
    const outer = this.failures;
    this.failures = node.handler ? NOWHERE : outer;
    let after = this.walk(node.block, places);
    const failed = this.failures;
    this.failures = outer;
    if (node.handler) after = this.join(after, this.walk(node.handler.body, failed ?? NOWHERE));
    if (!node.finalizer) return after;
    const count = this.changes;
    const last = this.walk(node.finalizer, after);
    // A `return` or an error in the block also goes through `finally`, and an arrow cannot show where it goes next.
    if (this.changes !== count) this.problems.push('A `finally` block holds a section or an exit. Put it after the `try` statement.');
    return last;
  }

  /** Follows one node, and gives the places after it. */
  walk(node: AnyNode, places: Places, label?: string): Places {
    if (this.isSection(node)) return this.section(node as CallExpression, places);
    switch (node.type) {
      case 'FunctionExpression':
      case 'FunctionDeclaration':
      case 'ArrowFunctionExpression':
      case 'ClassExpression':
      case 'ClassDeclaration':
        this.otherFunction(node);
        return places;
      case 'MemberExpression':
        if (this.isCtx(node.object) && this.memberName(node) === 'section') this.problems.push(`${this.quote(node)} is not a direct call. Call it directly in run().`);
        break;
      case 'IfStatement':
      case 'ConditionalExpression': {
        const [yes, no] = this.test(node.test, places);
        const before = this.changes;
        const after = this.join(this.walk(node.consequent, yes), node.alternate ? this.walk(node.alternate, no) : no);
        // A branch with no section and no exit does not change the path, so its condition is not necessary.
        return this.changes === before && !this.holdsSection(node.test) ? places : after;
      }
      case 'LogicalExpression':
        return this.shortCircuit(node.left, node.right, node.operator, places);
      case 'AssignmentExpression':
        if (['&&=', '||=', '??='].includes(node.operator)) return this.shortCircuit(node.left, node.right, node.operator.slice(0, 2), places);
        break;
      case 'ForStatement':
        return this.loop(node.init ? this.walk(node.init, places) : places, label, node);
      case 'WhileStatement':
        return this.loop(places, label, node);
      case 'DoWhileStatement':
        return this.loop(places, label, { test: node.test, body: node.body, bodyFirst: true });
      case 'ForOfStatement':
      case 'ForInStatement': {
        const item = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]!.id : node.left;
        const each = `${this.text(item)} ${node.type === 'ForOfStatement' ? 'of' : 'in'} ${this.text(node.right)}`;
        return this.loop(this.walk(node.right, places), label, { each, body: node.body });
      }
      case 'LabeledStatement': {
        if (/^(For|While|DoWhile)/.test(node.body.type)) return this.walk(node.body, places, node.label.name);
        const target: Target = { label: node.label.name, loop: false, plain: false, breaks: NOWHERE, continues: NOWHERE, exits: 0 };
        const before = this.changes;
        this.targets.push(target);
        const after = this.walk(node.body, places);
        this.targets.pop();
        return this.unchanged(before, target) ? places : this.join(after, target.breaks);
      }
      case 'SwitchStatement': {
        const from = this.walk(node.discriminant, places);
        const value = this.operand(node.discriminant);
        const before = this.changes;
        const target: Target = { label, loop: false, plain: true, breaks: NOWHERE, continues: NOWHERE, exits: 0 };
        this.targets.push(target);
        let after = NOWHERE;
        for (const { test, consequent } of node.cases) {
          after = this.join(after, when(from, test ? `${value} === ${this.operand(test)}` : 'default'));
          for (const statement of consequent) after = this.walk(statement, after);
        }
        this.targets.pop();
        const other = node.cases.some((one) => one.test === null) ? NOWHERE : when(from, 'default');
        return this.unchanged(before, target) ? from : this.join(after, other, target.breaks);
      }
      case 'BreakStatement':
      case 'ContinueStatement':
        return this.exit(node, places);
      case 'ReturnStatement':
        this.returns = this.join(this.returns, node.argument ? this.walk(node.argument, places) : places);
        this.changes += 1;
        return NOWHERE;
      case 'ThrowStatement':
        this.canFail(this.walk(node.argument, places));
        this.changes += 1;
        return NOWHERE;
      case 'TryStatement':
        return this.tryStatement(node, places);
    }
    let after = places;
    for (const child of childrenOf(node)) after = this.walk(child, after);
    if (node.type === 'CallExpression' || node.type === 'NewExpression' || node.type === 'AwaitExpression' || node.type === 'MemberExpression') this.canFail(after);
    return after;
  }
}

/** The child nodes in the order of the code. */
function childrenOf(node: AnyNode): AnyNode[] {
  return Object.values(node)
    .flat()
    .filter((value: unknown): value is AnyNode => typeof value === 'object' && value !== null && typeof (value as AnyNode).type === 'string')
    // `{ a }` holds one node as its key and as its value.
    .filter((child, index, all) => all.indexOf(child) === index)
    .sort((a, b) => a.start - b.start);
}

/** Parses the source of a function. The source of a method needs an object around it, and other sources do not. */
function parseRun(source: string): { code: string; comments: Comment[]; run: FunctionNode } | undefined {
  for (const code of [`({${source}\n})`, `(${source}\n)`]) {
    try {
      const comments: Comment[] = [];
      // `module` accepts `import.meta`.
      const statement = parse(code, { ecmaVersion: 'latest', sourceType: 'module', checkPrivateFields: false, onComment: comments }).body[0];
      const expression = statement?.type === 'ExpressionStatement' ? statement.expression : undefined;
      const property = expression?.type === 'ObjectExpression' ? expression.properties[0] : undefined;
      const run = property?.type === 'Property' ? property.value : expression;
      if (run?.type === 'FunctionExpression' || run?.type === 'ArrowFunctionExpression') return { code, comments, run };
    } catch {
      // The other form can match.
    }
  }
  return undefined;
}

/**
 * Makes the diagram of a workflow from the source of its `run()`. A workflow with no
 * section has no diagram and no problem. `problems` names each section that the diagram
 * cannot hold.
 */
export function workflowDiagram(run: unknown): { diagram?: WorkflowDiagram; problems: readonly string[] } {
  const source = typeof run === 'function' ? Function.prototype.toString.call(run) : '';
  if (!/\bsection\b/.test(source)) return { problems: [] };
  const parsed = parseRun(source);
  if (parsed === undefined) return { problems: /\.\s*section\s*\(/.test(source) ? ['Zelkova cannot read the source of run(), so it cannot find the sections.'] : [] };

  const reader = new Reader(parsed.code, parsed.comments);
  reader.bindContext(parsed.run.params[1]);
  if (!reader.usesSections(parsed.run.body)) return { problems: [...reader.problems] };
  const end = reader.read(parsed.run.body);
  const { sections, arrows, problems } = reader;
  if (sections.length === 0 || problems.length > 0) return { problems: [...new Set(problems)] };
  const all = [...arrows.values(), ...[...end].map(([from, condition]) => ({ from, to: sections.length + 1, condition }))];
  return {
    diagram: { sections, arrows: all.map(({ from, to, condition }) => ({ from, to, ...(condition === null ? {} : { when: condition.join(' || ') }) })) },
    problems: [],
  };
}
