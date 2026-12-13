import { z } from 'zod';

import { isBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';
import { Workflow } from '../runtime/index.js';
import type { BuiltInWorkflow, WorkflowContext, WorkflowInstance } from '../runtime/index.js';

// The built-in workflow of the session check on a schedule (SPECS.md, section "Browser
// connections", part 4). The router starts it only from its own schedule record.

export const CHECK_SESSION_WORKFLOW = 'zelkova.browser.check-session';

/** The prefix of the name of the schedule record of a connection: `browser:<connection>`. */
export const CHECK_SCHEDULE_PREFIX = 'browser:';

/** The session check of one connection. The browser module gives it. */
export type CheckSessionStep = (connection: string, signal: AbortSignal, runId: string) => Promise<{ connection: string; ok: true }>;

export class CheckSession implements WorkflowInstance {
  constructor(private readonly check: CheckSessionStep) {}

  run(input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const { connection } = input as { connection: string };
    return ctx.step('check', () => this.check(connection, ctx.signal, ctx.runId));
  }
}

Workflow({
  name: CHECK_SESSION_WORKFLOW,
  description: 'Checks the session of a browser connection.',
  input: z.object({ connection: z.string() }),
  version: 1,
  permissions: [],
})(CheckSession);

/** The built-in workflows of the browser module: the session check, if the application has a browser adapter. */
export function browserBuiltIns(adapters: Readonly<Record<string, ConfiguredAdapter | undefined>>): BuiltInWorkflow[] {
  const hasBrowser = Object.values(adapters).some((configured) => typeof configured?.adapter === 'function' && isBrowserAdapter(configured.adapter));
  return hasBrowser ? [{ target: CheckSession, managedBy: 'browser' }] : [];
}
