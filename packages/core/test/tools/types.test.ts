import { describe, expect, expectTypeOf, it } from 'vitest';

import { fromOperation } from '../../src/tools/index.js';
import type { ToolCaller, ToolInput, ToolName } from '../../src/tools/index.js';
import type { CrmContext } from './support/fixtures.js';

const registered = [
  fromOperation('crm.customerByEmail', { name: 'lookup_customer', description: 'Find a customer by email address' }),
  fromOperation('crm.whoAmI', { name: 'who_am_i', description: 'The operation context' }),
] as const;

// The application fills in the registry. This file fills it in for the type checks of the tests.
declare module '../../src/tools/types.js' {
  interface Registry {
    tools: typeof registered;
    contexts: { crm: CrmContext };
  }
}

describe('the types of ctx.tools.call', () => {
  it('takes the tool names of the registry and the input of each operation', () => {
    expect(registered.map((tool) => tool.name)).toEqual(['lookup_customer', 'who_am_i']);
    expectTypeOf<ToolName>().toEqualTypeOf<'lookup_customer' | 'who_am_i'>();
    expectTypeOf<ToolInput<'lookup_customer'>>().toEqualTypeOf<{ email: string }>();
    expectTypeOf<ToolCaller['call']>().parameter(0).toEqualTypeOf<'lookup_customer' | 'who_am_i'>();
  });
});
