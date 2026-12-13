import { DatabaseAdapter, configureAdapter, markBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type {
  AdapterCallContext,
  AdapterOperation,
  BrowserAdapterSettings,
  BrowserConnectionConfig,
  BrowserDriver,
  BrowserSessions,
  BrowserWorker,
  DataAdapter,
  StorageState,
} from '@zelkovajs/adapter-kit/contracts';
import { z } from 'zod';

import { DataContext, DataSource, Operation, Workflow, ZelkovaModule, defineRoles, fromOperation } from '../../src/index.js';
import { ZelkovaError } from '../../src/contracts/index.js';
import type { DataAdapterClient, WorkflowContext } from '../../src/index.js';
import type { Clock } from '../../src/contracts/index.js';
import { systemClock } from '../../src/contracts/index.js';

// A fake browser adapter for the tests of the browser module. Startup step 6 gives it
// the port through `bind`, as for the adapter of #410. With no session, the fake fails
// its session check, as a browser adapter does: `markExpired`, then `credential_rejected`.

/** The port of the started instance. `bind` sets it. */
export const port: { sessions: BrowserSessions | null } = { sessions: null };
/** Each call of `bind`, with the open state of the instance at the call. */
export const binds: Array<{ connection: string; sessions: BrowserSessions; worker: BrowserWorker; settings: BrowserAdapterSettings; opened: boolean; driver: BrowserDriver }> = [];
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
  #opened = false;
  constructor(private readonly config: BrowserConnectionConfig) {}
  get browser() {
    return { connection: this.config.connection, origins: this.config.origins, loginUrl: this.config.loginUrl, maxContexts: this.config.maxContexts ?? 1 };
  }
  bind(sessions: BrowserSessions, worker: BrowserWorker, settings: BrowserAdapterSettings): BrowserDriver {
    port.sessions = sessions;
    const driver: BrowserDriver = {
      // An upload runs this check. A state passes, as a valid session does.
      check: async (state) => state,
      openLoginView: async () => {
        throw new Error('The fake has no login view.');
      },
    };
    binds.push({ connection: this.config.connection, sessions, worker, settings, opened: this.#opened, driver });
    return driver;
  }
  operations(): Record<string, AdapterOperation> {
    return { visit: { input: z.object({}), effect: 'read' } };
  }
  async open(): Promise<void> {
    this.#opened = true;
  }
  async close(): Promise<void> {}
  async execute(_operation: string, _input: unknown, ctx: AdapterCallContext): Promise<unknown> {
    const sessions = port.sessions;
    if (sessions === null) throw new Error('The test did not set the port.');
    const lease = await sessions.lease(this.config.connection, ctx.signal);
    calls.leased += 1;
    try {
      const session = await sessions.read(this.config.connection);
      if (session.state === null) {
        await sessions.markExpired(this.config.connection, session.version);
        throw new ZelkovaError('source_unavailable', `The session check of ${this.config.connection} failed.`, {
          reason: 'credential_rejected',
          connection: this.config.connection,
          sessionVersion: session.version,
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

/** The connections `portal` and `crm-web`. The adapter of `crm-web` has the name `crm`, so the two names differ. */
@ZelkovaModule({
  ...shared,
  roles: defineRoles({ visitor: ['portal:use'], 'portal-user': ['portal:use', 'connections:portal', 'connections:crm-web'] }),
  adapters: { portal: configureAdapter(FakeBrowser, portal), crm: configureAdapter(FakeBrowser, crmWeb) },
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
