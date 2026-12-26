import { describe, expect, it, vi } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { Permission } from '../../src/contracts/index.js';

import { accessContribution, defineRoles } from '../../src/access/index.js';
import type { ConnectionBinding, OperationRef } from '../../src/access/index.js';
import { manualClock } from '../logger/support/clock.js';
import {
  ALICE,
  BOB,
  FakeRoles,
  changingSecrets,
  declared,
  fakeBinding,
  fakeSecrets,
  grantCaller,
  rejection,
  sessionCaller,
  startAccess,
} from './support/fakes.js';
import type { FakeInstance } from './support/fakes.js';

const roles = defineRoles({
  'sales-analyst': ['crm:read', 'reports:run', 'reports:read', 'reports:write', 'model:default'],
  'report-approver': {
    description: 'Approves reports before they are published',
    grants: ['reports:approve', 'reports:read'],
  },
});

const declaredPermissions = declared({
  'crm:read': ['tool:crm-search', 'operation:crm.findAccounts'],
  'reports:run': ['workflow:monthly-sales-report'],
  'reports:read': ['tool:report-read'],
  'reports:write': ['tool:report-write'],
  'reports:approve': ['workflow:monthly-sales-report'],
  'model:default': ['model:default'],
});

const crmFind: OperationRef = { context: 'crm', operation: 'findAccounts', requires: ['crm:read'], adapters: ['crm-db'] };
const warehouseLoad: OperationRef = {
  context: 'warehouse',
  operation: 'loadSales',
  requires: ['reports:read'],
  adapters: ['warehouse'],
};

async function startupError(promise: Promise<unknown>): Promise<string[]> {
  const error = await rejection(promise);
  expect(error.code).toBe('invalid_input');
  return error.details?.problems as string[];
}

describe('access management acceptance tests', () => {
  it('a role that grants crm:raed stops startup, and the problem names the role and the permission', async () => {
    const problems = await startupError(
      startAccess({ roles: { ...roles, 'typo-role': ['crm:raed'] }, declared: declaredPermissions }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('typo-role');
    expect(problems[0]).toContain('crm:raed');
  });

  it('a tool that requires invoices:send, which no role grants, stops startup, and the problem names the tool', async () => {
    const problems = await startupError(
      startAccess({
        roles,
        declared: declared({ ...Object.fromEntries(declaredPermissions.all()), 'invoices:send': ['tool:send-invoice'] }),
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('invoices:send');
    expect(problems[0]).toContain('tool:send-invoice');
  });

  it('a role that grants zelkova:accounts, or a role named admin, stops startup', async () => {
    const grantsAdmin = await startupError(
      startAccess({ roles: { ...roles, helper: ['zelkova:accounts'] }, declared: declaredPermissions }),
    );
    expect(grantsAdmin.join('\n')).toContain('zelkova:accounts');

    const namedAdmin = await startupError(
      startAccess({ roles: { ...roles, admin: ['crm:read'] }, declared: declaredPermissions }),
    );
    expect(namedAdmin.join('\n')).toContain('"admin"');

    // Startup reports every problem, not only the first.
    const both = await startupError(
      startAccess({ roles: { ...roles, admin: ['zelkova:accounts', 'crm:raed'] }, declared: declaredPermissions }),
    );
    expect(both).toHaveLength(3);
  });

  it('a grant scoped to crm:read refuses reports:run with details.missing', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    const error = await f.access.scope(() =>
      rejection(f.access.require(grantCaller(BOB, ['crm:read']), ['reports:run'], { attempt: 'tool:report-run' })),
    );
    expect(error.code).toBe('permission_denied');
    expect(error.details).toEqual({ missing: ['reports:run'] });
  });

  it('an owner passes a zelkova: check in a session and fails with session_required through an OAuth token', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(ALICE, { systemRole: 'owner' });
    await f.access.scope(() => f.access.require(sessionCaller(ALICE), ['zelkova:accounts']));
    const error = await f.access.scope(() =>
      rejection(f.access.require(grantCaller(ALICE, ['crm:read']), ['zelkova:accounts'])),
    );
    expect(error.code).toBe('permission_denied');
    expect(error.details).toEqual({ missing: ['zelkova:accounts'], reason: 'session_required' });
    expect(f.entries.at(-1)?.meta).toMatchObject({ reason: 'session_required', via: 'grant' });

    // A member without the permission gets no reason.
    f.roles.set(BOB, {});
    const member = await f.access.scope(() => rejection(f.access.require(grantCaller(BOB, []), ['zelkova:accounts'])));
    expect(member.details).toEqual({ missing: ['zelkova:accounts'] });
  });

  it('a role that the roles file no longer defines warns once with the count, and its holders lose it', async () => {
    const identity = new FakeRoles();
    identity.set(ALICE, { appRoles: ['old-role', 'sales-analyst'] });
    identity.set(BOB, { appRoles: ['old-role'] });
    identity.set('acc_01JD3Q0000000000000000000C' as typeof BOB, { appRoles: ['old-role'] });
    const f = await startAccess({ roles, declared: declaredPermissions }, identity);

    const warnings = f.lines.filter((line) => line.level === 'warn' && line.role === 'old-role');
    expect(warnings).toEqual([expect.objectContaining({ module: 'access', role: 'old-role', accounts: 3 })]);

    const explained = await f.access.scope(() => f.access.explain(sessionCaller(ALICE)));
    expect(explained.ignoredRoles).toEqual(['old-role']);
    expect(Object.keys(explained.fromRoles)).toEqual(['sales-analyst']);
    expect(await f.access.scope(() => f.access.effectivePermissions(sessionCaller(BOB)))).toEqual(new Set());
  });

  it('a request keeps its permissions after a role removal, and the next request does not have them', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    const bob = sessionCaller(BOB);

    await f.access.scope(async () => {
      await f.access.require(bob, ['crm:read']);
      f.roles.set(BOB, { appRoles: [] });
      await f.access.require(bob, ['crm:read']);
      expect(await f.access.effectivePermissions(bob)).toContain('crm:read');
    });
    expect(f.roles.reads).toBe(1);

    const error = await f.access.scope(() => rejection(f.access.require(bob, ['crm:read'])));
    expect(error.code).toBe('permission_denied');
  });

  it('an operation that requires crm:read, for a caller without it, fails and touches no adapter', async () => {
    const crm = fakeBinding('crm-db');
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [crm],
      secrets: fakeSecrets({ 'connection.crm-db': 'postgres://crm' }),
    });
    f.roles.set(BOB, { appRoles: ['report-approver'] });
    let ran = false;
    const error = await f.access.scope(() =>
      rejection(
        f.access.operation(sessionCaller(BOB), crmFind, async (adapters) => {
          ran = true;
          adapters.get<{ query(q: string): void }>('crm-db').query('select');
        }),
      ),
    );
    expect(error.code).toBe('permission_denied');
    expect(error.details).toEqual({ missing: ['crm:read'] });
    expect(ran).toBe(false);
    expect(crm.calls).toEqual([]);
    expect(f.entries).toEqual([
      expect.objectContaining({
        kind: 'access.denied',
        accountId: BOB,
        outcome: 'error',
        errorCode: 'permission_denied',
        name: 'operation:crm.findAccounts',
        meta: { missing: 'crm:read', via: 'session' },
      }),
    ]);
  });

  it('an operation of the crm context that asks the AdapterSet for warehouse gets internal', async () => {
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [fakeBinding('crm-db'), fakeBinding('warehouse')],
      secrets: fakeSecrets({ 'connection.crm-db': 'a', 'connection.warehouse': 'b' }),
    });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    const error = await f.access.scope(() =>
      rejection(f.access.operation(sessionCaller(BOB), crmFind, async (adapters) => adapters.get('warehouse'))),
    );
    expect(error.code).toBe('internal');

    // The declared adapter works.
    const instance = await f.access.scope(() =>
      f.access.operation(sessionCaller(BOB), crmFind, async (adapters) => adapters.get<{ adapter: string }>('crm-db')),
    );
    expect(instance.adapter).toBe('crm-db');
  });

  it('without connection.crm-db, startup succeeds, a crm operation fails with source_unavailable, and other contexts work', async () => {
    const crm = fakeBinding('crm-db');
    const warehouse = fakeBinding('warehouse');
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [crm, warehouse],
      secrets: fakeSecrets({ 'connection.warehouse': 'postgres://warehouse' }),
    });
    expect(crm.opened).toEqual([]);
    expect(warehouse.opened).toEqual(['postgres://warehouse']);
    expect(f.lines).toContainEqual(
      expect.objectContaining({ level: 'error', module: 'access', adapter: 'crm-db', errorCode: 'not_found' }),
    );
    expect(f.access.connections()).toEqual([
      expect.objectContaining({ adapter: 'crm-db', kind: 'fake', status: 'unavailable', lastErrorCode: 'not_found' }),
      expect.objectContaining({ adapter: 'warehouse', status: 'available', lastErrorCode: null, lastErrorAt: null }),
    ]);

    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    const bob = sessionCaller(BOB);
    let ran = false;
    const error = await f.access.scope(() =>
      rejection(
        f.access.operation(bob, crmFind, async () => {
          ran = true;
        }),
      ),
    );
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toEqual({ source: 'crm-db' });
    expect(ran).toBe(false);

    const result = await f.access.scope(() => f.access.operation(bob, warehouseLoad, async () => 'rows'));
    expect(result).toBe('rows');
  });
});

describe('an adapter whose database lacks a migration (#800)', () => {
  it('stays unavailable, logs the reason, and reports the adapter for /readyz', async () => {
    const crm = fakeBinding('crm-db');
    crm.open = async () => {
      throw new ZelkovaError('conflict', 'The PostgreSQL database lacks 1 migration(s).', { reason: 'pending_migrations', missing: ['x'] });
    };
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [crm, fakeBinding('warehouse')],
      secrets: fakeSecrets({ 'connection.crm-db': 'pw', 'connection.warehouse': 'pw' }),
    });
    expect(f.lines).toContainEqual(
      expect.objectContaining({ level: 'error', adapter: 'crm-db', errorCode: 'conflict', reason: 'pending_migrations' }),
    );
    expect(f.access.pendingMigrations()).toEqual(['crm-db']);
    await f.access.close();
  });

  it('reports an open adapter while a call has found a missing migration (#837)', async () => {
    let pending: string[] = [];
    const crm = fakeBinding('crm-db');
    const open = crm.open.bind(crm);
    crm.open = async (credential) => Object.assign((await open(credential)) as object, { pendingMigrations: () => pending });
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [crm, fakeBinding('warehouse')],
      secrets: fakeSecrets({ 'connection.crm-db': 'pw', 'connection.warehouse': 'pw' }),
    });
    expect(f.access.pendingMigrations()).toEqual([]);
    pending = ['x'];
    expect(f.access.pendingMigrations()).toEqual(['crm-db']);
    pending = [];
    expect(f.access.pendingMigrations()).toEqual([]);
    await f.access.close();
  });
});

describe('the open of an adapter whose host gives no answer (#690)', () => {
  /** A crm-db binding whose open waits until the test calls `end`. Each other binding opens at once. */
  function hangingCrm(fail = false) {
    const crm = fakeBinding('crm-db');
    const open = crm.open.bind(crm);
    let end!: () => void;
    const answer = new Promise<void>((resolve) => {
      end = resolve;
    });
    let started = false;
    crm.open = async (credential) => {
      started = true;
      await answer;
      crm.failOpen = fail;
      return open(credential);
    };
    return { crm, end, started: () => started };
  }

  async function startWithHangingCrm(fail = false) {
    const clock = manualClock();
    const hanging = hangingCrm(fail);
    const warehouse = fakeBinding('warehouse');
    const pending = startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [hanging.crm, warehouse],
      secrets: fakeSecrets({ 'connection.crm-db': 'pw-1', 'connection.warehouse': 'pw-2' }),
      clock,
    });
    await vi.waitFor(() => expect(hanging.started()).toBe(true));
    return { clock, hanging, warehouse, pending };
  }

  it('startup waits 5 seconds, crm-db is unavailable, and it opens when its open ends', async () => {
    const { clock, hanging, pending } = await startWithHangingCrm();
    let ready = false;
    void pending.then(() => {
      ready = true;
    });
    clock.advance(4_999);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ready).toBe(false);
    clock.advance(1);
    const f = await pending;

    expect(f.access.connections().map((c) => [c.adapter, c.status, c.lastErrorCode])).toEqual([
      ['crm-db', 'unavailable', null],
      ['warehouse', 'available', null],
    ]);
    expect(f.lines.filter((line) => line.level === 'warn' && line.module === 'access')).toEqual([
      expect.objectContaining({ adapter: 'crm-db', msg: expect.stringContaining('did not open in 5 seconds') }),
    ]);
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    const bob = sessionCaller(BOB);
    const error = await f.access.scope(() => rejection(f.access.operation(bob, crmFind, async () => 'rows')));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toEqual({ source: 'crm-db' });

    hanging.end();
    await vi.waitFor(() => expect(f.access.connections()[0]?.status).toBe('available'));
    const credential = await f.access.scope(() =>
      f.access.operation(bob, crmFind, async (adapters) => adapters.get<FakeInstance>('crm-db').credential),
    );
    expect(credential).toBe('pw-1');
    expect(f.lines.filter((line) => line.level === 'error')).toEqual([]);
    await f.access.close();
    expect(hanging.crm.closed).toHaveLength(1);
  });

  it('logs a first open that fails after the wait as a failed open, and the adapter stays unavailable', async () => {
    const { clock, hanging, pending } = await startWithHangingCrm(true);
    clock.advance(5_000);
    const f = await pending;

    hanging.end();
    await vi.waitFor(() => expect(f.access.connections()[0]?.lastErrorCode).toBe('source_unavailable'));
    expect(f.access.connections()[0]?.status).toBe('unavailable');
    expect(f.lines).toContainEqual(
      expect.objectContaining({ level: 'error', msg: 'An adapter did not open. The adapter is unavailable.', adapter: 'crm-db' }),
    );
    await f.access.close();
  });
});

describe('connection credentials', () => {
  /** Starts an operation on crm-db that waits until the test calls `finish`. */
  function heldOperation(f: Awaited<ReturnType<typeof startAccess>>) {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let used: FakeInstance | undefined;
    const done = f.access.scope(() =>
      f.access.operation(sessionCaller(BOB), crmFind, async (adapters) => {
        await gate;
        used = adapters.get<FakeInstance>('crm-db');
        return used.credential;
      }),
    );
    return { finish, done, used: () => used };
  }

  async function crmCredential(f: Awaited<ReturnType<typeof startAccess>>): Promise<string | null> {
    return f.access.scope(() =>
      f.access.operation(sessionCaller(BOB), crmFind, async (adapters) => adapters.get<FakeInstance>('crm-db').credential),
    );
  }

  it('a running operation finishes on the old instance, a later one uses the new one, and the old one then closes', async () => {
    const crm = fakeBinding('crm-db');
    const secrets = changingSecrets({ 'connection.crm-db': 'pw-1' });
    const f = await startAccess({ roles, declared: declaredPermissions, bindings: [crm], secrets });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });

    const held = heldOperation(f);
    secrets.change('connection.crm-db', 'pw-2');
    await vi.waitFor(() => expect(crm.opened).toEqual(['pw-1', 'pw-2']));
    expect(await crmCredential(f)).toBe('pw-2');
    expect(crm.closed).toEqual([]);

    held.finish();
    expect(await held.done).toBe('pw-1');
    await vi.waitFor(() => expect(crm.closed).toEqual([expect.objectContaining({ credential: 'pw-1' })]));
    expect(f.access.connections()[0]).toMatchObject({ status: 'available', lastErrorCode: null });
    expect(JSON.stringify(f.lines)).not.toContain('pw-');

    await f.access.close();
    expect(crm.closed).toEqual([expect.objectContaining({ credential: 'pw-1' }), expect.objectContaining({ credential: 'pw-2' })]);
    // After the close, a change opens no adapter.
    secrets.change('connection.crm-db', 'pw-3');
    await Promise.resolve();
    expect(crm.opened).toEqual(['pw-1', 'pw-2']);
  });

  it('closes the old instance after access.credentialDrainTimeout, also while an operation runs on it', async () => {
    const clock = manualClock();
    const crm = fakeBinding('crm-db');
    const secrets = changingSecrets({ 'connection.crm-db': 'pw-1' });
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [crm],
      secrets,
      clock,
      settings: { credentialDrainTimeout: '5s' },
    });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });

    const held = heldOperation(f);
    secrets.change('connection.crm-db', 'pw-2');
    await vi.waitFor(() => expect(crm.opened).toEqual(['pw-1', 'pw-2']));
    clock.advance(4_999);
    expect(crm.closed).toEqual([]);
    clock.advance(1);
    await vi.waitFor(() => expect(crm.closed).toEqual([expect.objectContaining({ credential: 'pw-1' })]));

    held.finish();
    await held.done;
    expect(crm.closed).toHaveLength(1);
    await f.access.close();
  });

  it('keeps the old instance when the new credential does not open, and logs an error without the credential', async () => {
    const crm = fakeBinding('crm-db');
    const secrets = changingSecrets({ 'connection.crm-db': 'pw-1' });
    const f = await startAccess({ roles, declared: declaredPermissions, bindings: [crm], secrets });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });

    crm.failOpen = true;
    secrets.change('connection.crm-db', 'pw-2');
    await vi.waitFor(() => expect(f.access.connections()[0]?.lastErrorCode).toBe('source_unavailable'));

    expect(crm.opened).toEqual(['pw-1', 'pw-2']);
    expect(await crmCredential(f)).toBe('pw-1');
    expect(crm.closed).toEqual([]);
    expect(f.access.connections()[0]).toMatchObject({ status: 'available', lastErrorAt: expect.any(String) });
    expect(f.lines).toContainEqual(
      expect.objectContaining({
        level: 'error',
        module: 'access',
        msg: 'An adapter did not open with the new credential. The adapter keeps its current instance.',
        adapter: 'crm-db',
        errorCode: 'source_unavailable',
      }),
    );
    expect(JSON.stringify(f.lines)).not.toContain('pw-');
    await f.access.close();
  });

  it('opens an adapter with no restart when its secret gets its first value', async () => {
    const crm = fakeBinding('crm-db');
    const secrets = changingSecrets({});
    const f = await startAccess({ roles, declared: declaredPermissions, bindings: [crm], secrets });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    expect(f.access.connections()[0]?.status).toBe('unavailable');

    secrets.change('connection.crm-db', 'pw-1');
    await vi.waitFor(() => expect(f.access.connections()[0]?.status).toBe('available'));
    expect(await crmCredential(f)).toBe('pw-1');
    await f.access.close();
  });

  it('opens the adapter again when its credential changes while startup opens it', async () => {
    const crm = fakeBinding('crm-db');
    const secrets = changingSecrets({ 'connection.crm-db': 'pw-1' });
    const open = crm.open.bind(crm);
    crm.open = async (credential) => {
      // The value changes after the first open read it, and before access management ends its startup.
      if (credential === 'pw-1') secrets.change('connection.crm-db', 'pw-2');
      return open(credential);
    };
    const f = await startAccess({ roles, declared: declaredPermissions, bindings: [crm], secrets });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });

    await vi.waitFor(() => expect(crm.opened).toEqual(['pw-1', 'pw-2']));
    expect(await crmCredential(f)).toBe('pw-2');
    await f.access.close();
  });

  it('refuses an access.credentialDrainTimeout that is not longer than 0ms', async () => {
    const error = await rejection(startAccess({ roles, declared: declaredPermissions, settings: { credentialDrainTimeout: '0s' } }));
    expect(error.code).toBe('invalid_input');
  });
});

describe('access management', () => {
  it('computes the union of the roles, intersected with the grant scope', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(BOB, { appRoles: ['sales-analyst', 'report-approver'] });
    const all = await f.access.scope(() => f.access.effectivePermissions(sessionCaller(BOB)));
    expect([...all].sort()).toEqual([
      'crm:read', 'model:default', 'reports:approve', 'reports:read', 'reports:run', 'reports:write',
    ]);
    const narrowed = await f.access.scope(() =>
      f.access.effectivePermissions(grantCaller(BOB, ['crm:read', 'model:default', 'invoices:send'])),
    );
    expect(narrowed).toEqual(new Set(['crm:read', 'model:default']));
  });

  it('gives a suspended or invited account no permissions, and require writes an access.denied entry', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(BOB, { status: 'suspended', systemRole: 'owner', appRoles: ['sales-analyst'] });
    f.roles.set(ALICE, { status: 'invited', appRoles: ['sales-analyst'] });
    for (const id of [BOB, ALICE]) {
      expect(await f.access.scope(() => f.access.effectivePermissions(sessionCaller(id)))).toEqual(new Set());
      const error = await f.access.scope(() => rejection(f.access.require(sessionCaller(id), ['crm:read'])));
      expect(error.code).toBe('permission_denied');
    }
    expect(f.entries.map((e) => [e.kind, e.accountId])).toEqual([
      ['access.denied', BOB],
      ['access.denied', ALICE],
    ]);
  });

  it('requireAdministrator passes an admin in a session, and refuses a member and an OAuth token of an owner', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(ALICE, { systemRole: 'admin' });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    await f.access.scope(() => f.access.requireAdministrator(sessionCaller(ALICE)));
    expect(f.entries).toEqual([]);

    const member = await f.access.scope(() =>
      rejection(f.access.requireAdministrator(sessionCaller(BOB), { attempt: 'admin:contexts' })),
    );
    expect(member.code).toBe('permission_denied');
    expect(member.details).toBeUndefined();
    const token = await f.access.scope(() => rejection(f.access.requireAdministrator(grantCaller(ALICE, ['crm:read']))));
    expect(token.details).toEqual({ reason: 'session_required' });

    expect(f.entries).toEqual([
      {
        kind: 'access.denied',
        accountId: BOB,
        outcome: 'error',
        errorCode: 'permission_denied',
        name: 'admin:contexts',
        meta: { via: 'session' },
      },
      {
        kind: 'access.denied',
        accountId: ALICE,
        outcome: 'error',
        errorCode: 'permission_denied',
        meta: { via: 'grant', reason: 'session_required' },
      },
    ]);
  });

  it('gives an account that does not exist no permissions', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    expect(await f.access.scope(() => f.access.effectivePermissions(sessionCaller(BOB)))).toEqual(new Set());
  });

  it('withholds zelkova: permissions from each caller that has no session', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(ALICE, { systemRole: 'owner', appRoles: ['report-approver'] });
    const vias = [
      { kind: 'adapter', adapterId: 'uad_01JD3Q00000000000000000000', platformUserId: 'U1' },
      { kind: 'service-credentials' },
      { kind: 'schedule', scheduleId: 'sch_01JD3Q00000000000000000000' },
    ] as const;
    for (const via of vias) {
      const p = await f.access.scope(() => f.access.effectivePermissions({ accountId: ALICE, accountKind: 'person', via }));
      expect(p).toEqual(new Set(['reports:approve', 'reports:read']));
    }
    const inSession = await f.access.scope(() => f.access.effectivePermissions(sessionCaller(ALICE)));
    expect(inSession).toContain('zelkova:admins');
    expect(inSession).toContain('zelkova:logs');
  });

  it('throws internal outside a scope', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(BOB, {});
    for (const call of [
      () => f.access.effectivePermissions(sessionCaller(BOB)),
      () => f.access.require(sessionCaller(BOB), []),
      () => f.access.explain(sessionCaller(BOB)),
    ]) {
      expect((await rejection(call())).code).toBe('internal');
    }
  });

  it('explains the permissions of an owner through a grant', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(ALICE, { systemRole: 'owner', appRoles: ['report-approver'] });
    const explained = await f.access.scope(() => f.access.explain(grantCaller(ALICE, ['reports:read'])));
    expect(explained.permissions).toEqual(['reports:read']);
    expect(explained.narrowedByGrant).toBe(true);
    expect(explained.fromRoles['report-approver']).toEqual(['reports:approve', 'reports:read']);
    expect(explained.fromRoles.owner).toContain('zelkova:admins');
    expect(explained.sessionOnlyRemoved).toContain('zelkova:accounts');
    expect(explained.ignoredRoles).toEqual([]);
  });

  it('warns about a model permission that no role grants, and still starts', async () => {
    const f = await startAccess({
      roles,
      declared: declared({ ...Object.fromEntries(declaredPermissions.all()), 'model:large': ['model:large'] }),
    });
    expect(f.lines).toContainEqual(expect.objectContaining({ level: 'warn', msg: expect.stringContaining('model:large') }));
    expect([...f.access.roles().keys()]).toEqual(['sales-analyst', 'report-approver']);
  });

  it('refuses a role name that does not match the name pattern, and an invalid permission', async () => {
    const problems = await startupError(
      startAccess({ roles: { ...roles, 'Bad Name': ['crm:read'], other: ['not a permission' as Permission] }, declared: declaredPermissions }),
    );
    expect(problems).toHaveLength(2);
  });

  it('marks an adapter that fails to open unavailable, keeps the credential out of the line, and opens a binding with no secret', async () => {
    const broken = fakeBinding('crm-db', { failOpen: true });
    const local = fakeBinding('files', { secret: null });
    const f = await startAccess({
      roles,
      declared: declaredPermissions,
      bindings: [broken, local],
      secrets: fakeSecrets({ 'connection.crm-db': 'secret-credential' }),
    });
    expect(broken.opened).toEqual(['secret-credential']);
    expect(local.opened).toEqual([null]);
    expect(f.access.connections().map((c) => [c.adapter, c.status, c.lastErrorCode])).toEqual([
      ['crm-db', 'unavailable', 'source_unavailable'],
      ['files', 'available', null],
    ]);
    expect(f.access.connections()[0]?.lastErrorAt).toEqual(expect.any(String));
    expect(JSON.stringify(f.lines)).not.toContain('secret-credential');

    await f.access.close();
    expect(local.closed).toHaveLength(1);
    expect(broken.closed).toHaveLength(0);
  });

  it('declares the secret of each binding in secretReferences', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions, bindings: [fakeBinding('crm-db'), fakeBinding('files', { secret: null })] });
    expect(f.access.store.module).toBe('access');
    expect(f.access.store.migrations).toEqual([]);
    expect(f.access.store.secretReferences?.()).toEqual({ 'connection.crm-db': ['adapter:crm-db'] });
    expect(accessContribution([]).secretReferences?.()).toEqual({});
  });

  it('refuses an operation whose context names an adapter without a binding', async () => {
    const f = await startAccess({ roles, declared: declaredPermissions });
    f.roles.set(BOB, { appRoles: ['sales-analyst'] });
    const error = await f.access.scope(() => rejection(f.access.operation(sessionCaller(BOB), crmFind, async () => 1)));
    expect(error).toBeInstanceOf(ZelkovaError);
    expect(error.code).toBe('internal');
  });
});

describe('connectionDetails (#949)', () => {
  const DESCRIPTION = { type: 'database', source: [{ name: 'Host', value: 'db' }], operations: [] } satisfies ReturnType<NonNullable<ConnectionBinding['describe']>>;

  /** Access management with one adapter, whose instance has the given `grants`. */
  const start = (grants: unknown, changes: Partial<ConnectionBinding> = {}, clock = manualClock()) => {
    const binding: ConnectionBinding = {
      adapter: 'crm-db',
      kind: 'fake',
      secret: null,
      open: async () => ({ grants }),
      close: async () => {},
      describe: () => DESCRIPTION,
      ...changes,
    };
    return startAccess({ roles, declared: declaredPermissions, bindings: [binding], clock });
  };

  it('gives the state, the description and the grants of an open adapter', async () => {
    const f = await start(async () => [{ name: 'public.a', rights: ['select'] }, { name: 'public.b', rights: ['select'], note: 'Some rows.' }]);
    expect(await f.access.connectionDetails('crm-db')).toEqual({
      ...f.access.connections()[0],
      ...DESCRIPTION,
      grants: {
        status: 'read',
        items: [{ name: 'public.a', rights: ['select'], note: null }, { name: 'public.b', rights: ['select'], note: 'Some rows.' }],
        truncated: false,
      },
    });
    await f.access.close();
  });

  it('cuts a long list of grants', async () => {
    const f = await start(async () => Array.from({ length: 1_001 }, (_, i) => ({ name: `t${i}`, rights: ['select'] })));
    const { grants } = await f.access.connectionDetails('crm-db');
    expect(grants).toMatchObject({ status: 'read', truncated: true });
    expect(grants.status === 'read' && grants.items.length).toBe(1_000);
    await f.access.close();
  });

  it('reports an adapter that cannot read grants, and a read that fails', async () => {
    const without = await start(undefined);
    expect((await without.access.connectionDetails('crm-db')).grants).toEqual({ status: 'unsupported' });
    await without.access.close();
    const failing = await start(async () => {
      throw new ZelkovaError('source_unavailable', 'The host secret-host refused.');
    });
    expect(await failing.access.connectionDetails('crm-db')).toMatchObject({ ...DESCRIPTION, grants: { status: 'failed', errorCode: 'source_unavailable' } });
    await failing.access.close();
  });

  it('stops a slow read of the grants after 5 seconds, also when the adapter ignores the signal', async () => {
    const clock = manualClock();
    let signal: AbortSignal | undefined;
    const f = await start((ctx: { signal: AbortSignal }) => {
      signal = ctx.signal;
      return new Promise(() => {});
    }, {}, clock);
    const pending = f.access.connectionDetails('crm-db');
    await vi.waitFor(() => expect(signal).toBeDefined());
    clock.advance(5_000);
    expect(await pending).toMatchObject({ ...DESCRIPTION, grants: { status: 'failed', errorCode: 'timeout' } });
    expect(signal?.aborted).toBe(true);
    await f.access.close();
  });

  it('describes an unavailable adapter, and survives a description that fails', async () => {
    const open = async () => {
      throw new ZelkovaError('source_unavailable', 'No.');
    };
    const down = await start(undefined, { open });
    expect(await down.access.connectionDetails('crm-db')).toMatchObject({
      ...DESCRIPTION,
      status: 'unavailable',
      grants: { status: 'failed', errorCode: 'source_unavailable' },
    });
    const broken = await start(undefined, {
      open,
      describe: () => {
        throw new Error('bad configuration');
      },
    });
    expect(await broken.access.connectionDetails('crm-db')).toMatchObject({ type: null, source: null, operations: null });
  });

  it('refuses a name that no adapter has', async () => {
    const f = await start(undefined);
    expect((await rejection(f.access.connectionDetails('other'))).code).toBe('not_found');
    await f.access.close();
  });
});
