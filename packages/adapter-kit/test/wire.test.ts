import { describe, expectTypeOf, it } from 'vitest';

import type * as Core from '@zelkovajs/core/contracts';

import type * as Kit from '../src/index.js';

// The kit copies the wire types, so it has no run-time dependency on the core. The
// typecheck fails if a copy differs from the type of the core.
describe('the wire types', () => {
  it('equal the types of @zelkovajs/core/contracts', () => {
    expectTypeOf<Kit.IncomingMessage>().toEqualTypeOf<Core.IncomingMessage>();
    expectTypeOf<Kit.Reply>().toEqualTypeOf<Core.Reply>();
    expectTypeOf<Kit.OutboxItem>().toEqualTypeOf<Core.OutboxItem>();
  });
});
