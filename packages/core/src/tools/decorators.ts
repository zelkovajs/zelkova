import type { ToolClass, ToolOptions } from './types.js';

/** One `@Context` parameter. `method` is `undefined` for a constructor parameter. */
export interface ContextUse {
  context: string;
  index: number;
  method: string | symbol | undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the options keep the schemas of each tool.
const TOOLS = new WeakMap<object, ToolOptions<any, any>>();
const CONTEXT_USES = new WeakMap<object, ContextUse[]>();

/**
 * Marks a class as a tool. The decorator only records the options. The startup checks
 * in `defineTools` read them. The class has a `handle(input, ctx)` method.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the spec types the options loosely, so each tool keeps its own schemas.
export function Tool(options: ToolOptions<any, any>): ClassDecorator {
  return (target) => {
    TOOLS.set(target, options);
  };
}

/**
 * Injects a data context proxy. Allowed only in @Tool constructors. The decorator
 * records each use. The startup checks refuse each use outside a tool constructor.
 */
export function Context(name: string): ParameterDecorator {
  return (target, property, index) => {
    // On a constructor parameter, `target` is the class. On a method parameter, it is the prototype.
    const owner = property === undefined ? target : (target as { constructor: object }).constructor;
    let uses = CONTEXT_USES.get(owner);
    if (uses === undefined) {
      uses = [];
      CONTEXT_USES.set(owner, uses);
    }
    uses.push({ context: name, index, method: property });
  };
}

/** The options of a class that `@Tool` decorated, or `undefined`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see `Tool`.
export function toolOptionsOf(target: object): ToolOptions<any, any> | undefined {
  return TOOLS.get(target);
}

/** Each `@Context` use in the class, in its constructor and in its methods. */
export function contextUsesOf(target: object): readonly ContextUse[] {
  return CONTEXT_USES.get(target) ?? [];
}

export type { ToolClass };
