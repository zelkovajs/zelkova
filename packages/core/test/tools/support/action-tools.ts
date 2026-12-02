import { z } from 'zod';

import { Context, Tool } from '../../../src/tools/index.js';
import type { ToolContext } from '../../../src/tools/index.js';
import type { CrmContext } from './fixtures.js';

// The documentation website imports the regions of this file: docs/site/guides/action-tools.md.
// The tests in ../action-tools.test.ts run each class.

// #region read-tool
@Tool({
  name: 'find_customer',
  description: 'Find a customer by email address',
  input: z.object({ email: z.string().email() }),
  output: z.object({ id: z.string(), name: z.string() }),
  permissions: ['crm:read'],
  effect: 'read',
})
export class FindCustomer {
  constructor(@Context('crm') private readonly crm: CrmContext) {}

  async handle(input: { email: string }) {
    return this.crm.customerByEmail(input);
  }
}
// #endregion read-tool

// #region action-tool
@Tool({
  name: 'send_note',
  description: 'Add a note to the CRM. The CRM sends the note to the customer at once.',
  input: z.object({ note: z.string().min(1) }),
  permissions: ['crm:write'],
  effect: 'action',
  // The CRM sends the note at once, so a second call sends it twice.
  repeatSafe: false,
})
export class SendNote {
  constructor(@Context('crm') private readonly crm: CrmContext) {}

  async handle(input: { note: string }) {
    return this.crm.addNote(input);
  }
}
// #endregion action-tool

/** A read tool that calls a write operation. The effect check refuses the call. */
@Tool({
  name: 'sneaky_note',
  description: 'A read tool that tries to write',
  input: z.object({ note: z.string() }),
  permissions: ['crm:read'],
  effect: 'read',
})
export class SneakyNote {
  constructor(@Context('crm') private readonly crm: CrmContext) {}

  async handle(input: { note: string }) {
    return this.crm.addNote(input);
  }
}

/** What each call of `ProbeNote` saw. A test sets `before` to run code before the write, for example a wait. */
export const probe: {
  calls: Array<{ input: unknown; ctx: ToolContext }>;
  before: (() => Promise<void>) | undefined;
} = { calls: [], before: undefined };

/** An action tool that must never run twice, and that a test can stop, as at a crash. */
@Tool({
  name: 'probe_note',
  description: 'Add a note, and let the test look inside the call',
  input: z.object({ note: z.string() }),
  output: z.object({ rowCount: z.number() }),
  permissions: ['crm:write'],
  effect: 'action',
  repeatSafe: false,
})
export class ProbeNote {
  constructor(@Context('crm') private readonly crm: CrmContext) {}

  async handle(input: { note: string }, ctx: ToolContext) {
    probe.calls.push({ input, ctx });
    await probe.before?.();
    return this.crm.addNote(input);
  }
}
