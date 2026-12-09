import { DatabaseAdapter, configureAdapter, markBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, AdapterOperation, BrowserConnectionConfig, BrowserSessions, DataAdapter, StorageState } from '@zelkovajs/adapter-kit/contracts';
import { z } from 'zod';

import { DataContext, DataSource, Operation, Workflow, ZelkovaModule, defineRoles, fromOperation } from '../../src/index.js';
import { ZelkovaError } from '../../src/contracts/index.js';
import type { DataAdapterClient, WorkflowContext } from '../../src/index.js';
import type { Clock } from '../../src/contracts/index.js';
import { systemClock } from '../../src/contracts/index.js';

// A fake browser adapter for the tests of the browser module. The adapter package of
// #410 gets the port through `bind`. Until then, the test gives the port to the fake
// through `port.sessions` after the start. With no session, the fake fails its session
// check, as a browser adapter does: `markExpired`, then `credential_rejected`.

/** The port of the started instance. A test sets it after `app.start()`. */
export const port: { sessions: BrowserSessions | null } = { sessions: null };
/** The number of operations that got a lease. */
export const calls = { leased: 0 };

/** A cookie value that must appear in no log entry, reply, run result or error. */
export const MARKER = 'marker-7f3a9c';

export function sessionWith(value: string, domain = 'portal.example.test'): StorageState {
  return {
    cookies: [{ name: 'sid', value, domain, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
    origins: [{ origin: `https://${domain}`, localStorage: [{ name: 'token', value }] }],
  };
}

@DatabaseAdapter({ kind: 'fake-browser' })
export class FakeBrowser implements DataAdapter {
  constructor(private readonly config: BrowserConnectionConfig) {}
  operations(): Record<string, AdapterOperation> {
    return { visit: { input: z.object({}), effect: 'read' } };
  }
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async execute(_operation: string, _input: unknown, ctx: AdapterCallContext): Promise<unknown> {
    const sessions = port.sessions;
    if (sessions === null) throw new Error('The test did not set the port.');
    const lease = await sessions.lease(this.config.connection, ctx.signal);
    calls.leased += 1;
    try {
      const session = await sessions.read(this.config.connection);
      if (session === null) {
        // The row of a new connection has the version 0.
        await sessions.markExpired(this.config.connection, 0);
        throw new ZelkovaError('source_unavailable', `The session check of ${this.config.connection} failed.`, {
          reason: 'credential_rejected',
          connection: this.config.connection,
          sessionVersion: 0,
        });
      }
      // A real script reads the page, not the state. The result holds no cookie.
      return { hasSession: true, version: session.version };
    } finally {
      await lease.release();
    }
  }
}
markBrowserAdapter(FakeBrowser);

@DataContext('portal')
export class PortalContext {
  constructor(@DataSource('portal') private readonly site: DataAdapterClient) {}

  @Operation({ input: z.object({}), permissions: ['portal:use'] })
  visit(input: Record<string, never>) {
    return this.site.execute('visit', input);
  }

  @Operation({ input: z.object({}), permissions: ['portal:use'], onSourceFailure: 'partial' })
  visitPartial(input: Record<string, never>) {
    return this.site.execute('visit', input);
  }
}

@Workflow({ name: 'visit-portal', description: 'Visits the portal.', input: z.object({}), version: 1, permissions: ['portal:use'] })
export class VisitPortal {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('visit', () => ctx.tools.call('portal_visit', {}));
  }
}

@Workflow({ name: 'visit-portal-partial', description: 'Visits the portal with a partial result.', input: z.object({}), version: 1, permissions: ['portal:use'] })
export class VisitPortalPartial {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('visit', () => ctx.tools.call('portal_visit_partial', {}));
  }
}

const portal = { connection: 'portal', origins: ['https://portal.example.test'], loginUrl: 'https://portal.example.test/login' };
const crmWeb = { connection: 'crm-web', origins: ['https://crm.example.test'], loginUrl: 'https://crm.example.test/' };
const shared = {
  workflows: [VisitPortal, VisitPortalPartial],
  tools: [
    fromOperation('portal.visit', { name: 'portal_visit', description: 'Visits the portal.' }),
    fromOperation('portal.visitPartial', { name: 'portal_visit_partial', description: 'Visits the portal, with a partial result.' }),
  ],
  contexts: [PortalContext],
};

/** The connections `portal` and `crm-web`. */
@ZelkovaModule({
  ...shared,
  roles: defineRoles({ visitor: ['portal:use'], 'portal-user': ['portal:use', 'connections:portal', 'connections:crm-web'] }),
  adapters: { portal: configureAdapter(FakeBrowser, portal), 'crm-web': configureAdapter(FakeBrowser, crmWeb) },
})
export class TwoConnections {}

/** The same application after the code dropped `crm-web`. */
@ZelkovaModule({
  ...shared,
  roles: defineRoles({ visitor: ['portal:use'], 'portal-user': ['portal:use', 'connections:portal'] }),
  adapters: { portal: configureAdapter(FakeBrowser, portal) },
})
export class OneConnection {}

/** A clock whose time a test moves forward. Its timers are the timers of Node.js. */
export interface ShiftClock extends Clock {
  shift(ms: number): void;
}

export function shiftClock(): ShiftClock {
  let offset = 0;
  return {
    now: () => new Date(Date.now() + offset),
    setTimeout: systemClock.setTimeout,
    sleep: systemClock.sleep,
    shift(ms) {
      offset += ms;
    },
  };
}
