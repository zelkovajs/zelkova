import { describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';

import { currentAdapterSet, defineRoles } from '../../src/access/index.js';
import type { OperationRef } from '../../src/access/index.js';
import { BOB, declared, fakeBinding, fakeSecrets, sessionCaller, startAccess } from './support/fakes.js';

const roles = defineRoles({ 'sales-analyst': ['crm:read', 'reports:read'] });
const declaredPermissions = declared({
  'crm:read': ['operation:crm.findAccounts'],
  'reports:read': ['operation:warehouse.loadSales'],
});
const crmFind: OperationRef = { context: 'crm', operation: 'findAccounts', requires: ['crm:read'], adapters: ['crm-db'] };
const warehouseLoad: OperationRef = {
  context: 'warehouse',
  operation: 'loadSales',
  requires: ['reports:read'],
  adapters: ['warehouse'],
};

type FakeInstance = { adapter: string; query(q: string): void };

async function start() {
  const crm = fakeBinding('crm-db');
  const warehouse = fakeBinding('warehouse');
  const f = await startAccess({
    roles,
    declared: declaredPermissions,
    bindings: [crm, warehouse],
    secrets: fakeSecrets({ 'connection.crm-db': 'a', 'connection.warehouse': 'b' }),
  });
  f.roles.set(BOB, { appRoles: ['sales-analyst'] });
  return { ...f, crm, warehouse };
}

function internalError(fn: () => unknown): ZelkovaError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('internal');
    return error as ZelkovaError;
  }
  throw new Error('The function did not throw.');
}

describe('currentAdapterSet', () => {
  it('returns the AdapterSet of the current operation, with only the declared adapters', async () => {
    const f = await start();
    const result = await f.access.scope(() =>
      f.access.operation(sessionCaller(BOB), crmFind, async (adapters) => {
        // An await between the start of the operation and the call keeps the set.
        await Promise.resolve();
        const current = currentAdapterSet();
        expect(current).toBe(adapters);
        internalError(() => current.get('warehouse'));
        return current.get<FakeInstance>('crm-db').adapter;
      }),
    );
    expect(result).toBe('crm-db');
    expect(f.warehouse.calls).toEqual([]);
  });

  it('throws internal outside an operation, and touches no adapter', async () => {
    const f = await start();
    internalError(() => currentAdapterSet());
    // Inside a permission scope, but outside an operation.
    await f.access.scope(async () => {
      internalError(() => currentAdapterSet());
    });
    expect(f.crm.calls).toEqual([]);
    expect(f.warehouse.calls).toEqual([]);
  });

  it('gives an inner operation its own set, and gives the outer set back when the inner operation ends', async () => {
    const f = await start();
    const bob = sessionCaller(BOB);
    await f.access.scope(() =>
      f.access.operation(bob, crmFind, async (outer) => {
        await f.access.operation(bob, warehouseLoad, async (inner) => {
          expect(currentAdapterSet()).toBe(inner);
          internalError(() => currentAdapterSet().get('crm-db'));
        });
        expect(currentAdapterSet()).toBe(outer);
      }),
    );
  });

  it('keeps two concurrent operations apart', async () => {
    const f = await start();
    const bob = sessionCaller(BOB);
    const names = await f.access.scope(() =>
      Promise.all(
        [crmFind, warehouseLoad].map((op) =>
          f.access.operation(bob, op, async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return currentAdapterSet().get<FakeInstance>(op.adapters[0] ?? '').adapter;
          }),
        ),
      ),
    );
    expect(names).toEqual(['crm-db', 'warehouse']);
  });

  it('throws internal in code that the operation started and that runs after the operation ended', async () => {
    const f = await start();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late: Promise<unknown> = Promise.resolve();
    await f.access.scope(() =>
      f.access.operation(sessionCaller(BOB), crmFind, async () => {
        // This continuation keeps the async context of the operation, but it runs later.
        late = gate.then(() => currentAdapterSet());
      }),
    );
    release();
    const error = await late.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('internal');
    expect(f.crm.calls).toEqual([]);
  });
});
