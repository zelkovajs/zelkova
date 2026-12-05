import { afterAll, describe, expect, it } from 'vitest';

import { createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { Caller } from '../../src/contracts/index.js';
import { PUBLIC_URL, newServerHarness } from '../server/support/harness.js';
import type { ServerHarness } from '../server/support/harness.js';

// The routes of /v1/admin/schedules refuse each caller without a session, before they
// call the scheduler.

const ids = createIdGenerator(systemClock);

let shared: Promise<ServerHarness> | undefined;
afterAll(async () => {
  await (await shared)?.close();
});

const ROUTES = [
  ['GET', '/v1/admin/schedules'],
  ['GET', '/v1/admin/schedules/workflows'],
  ['POST', '/v1/admin/schedules'],
  ['GET', '/v1/admin/schedules/sch_1'],
  ['PATCH', '/v1/admin/schedules/sch_1'],
  ['DELETE', '/v1/admin/schedules/sch_1'],
  ['POST', '/v1/admin/schedules/sch_1/fire'],
  ['GET', '/v1/admin/schedules/sch_1/firings'],
] as const;

describe('the routes of /v1/admin/schedules', () => {
  it('refuse an OAuth token, a service credential and an adapter with 403 and session_required', async () => {
    shared ??= newServerHarness();
    const h = await shared;
    const callers: Caller[] = [
      { accountId: h.alice.id, accountKind: 'person', via: { kind: 'grant', grantId: ids('grant'), clientName: 'Claude' } },
      { accountId: h.alice.id, accountKind: 'service', via: { kind: 'service-credentials' } },
      { accountId: h.alice.id, accountKind: 'person', via: { kind: 'adapter', adapterId: ids('uad'), platformUserId: 'U1' } },
    ];
    for (const caller of callers) {
      const server = h.serverWith({ identity: { ...h.identity, authenticate: { ...h.identity.authenticate, session: async () => caller } } });
      for (const [method, url] of ROUTES) {
        const response = await server.fastify.inject({
          method,
          url,
          headers: { origin: PUBLIC_URL, ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}) },
          ...(method === 'PATCH' ? { payload: '{}' } : {}),
        });
        expect(response.statusCode, `${caller.via.kind} ${method} ${url}`).toBe(403);
        expect(response.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'session_required' } } });
      }
    }
  });
});
