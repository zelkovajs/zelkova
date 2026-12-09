import { describe, expectTypeOf, it } from 'vitest';

import type * as Kit from '@zelkovajs/adapter-kit';

import type * as Core from '../../src/contracts/index.js';

// The kit copies the wire types, so a chat service adapter loads nothing from the core. The
// typecheck fails if a copy differs from the type of the core.
describe('the wire types of @zelkovajs/adapter-kit', () => {
  it('equal the types of the core', () => {
    expectTypeOf<Kit.IncomingMessage>().toEqualTypeOf<Core.IncomingMessage>();
    expectTypeOf<Kit.Reply>().toEqualTypeOf<Core.Reply>();
    expectTypeOf<Kit.OutboxItem>().toEqualTypeOf<Core.OutboxItem>();
    expectTypeOf<Kit.RunOutboxItem>().toEqualTypeOf<Core.RunOutboxItem>();
    expectTypeOf<Kit.NoticeOutboxItem>().toEqualTypeOf<Core.NoticeOutboxItem>();
  });
});
