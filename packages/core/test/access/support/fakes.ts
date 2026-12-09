import { ZelkovaError, createIdGenerator, systemClock } from '../../../src/contracts/index.js';
import type { AccountId, Caller, Permission } from '../../../src/contracts/index.js';
import type { AccountStatus, RoleReader, SystemRole } from '../../../src/identity/index.js';
import type { NewLogEntry } from '../../../src/logger/index.js';

import { createAccess } from '../../../src/access/index.js';
import type { AccessOptions, ConnectionBinding, DeclaredPermissions, RunningAccess } from '../../../src/access/index.js';

const ids = createIdGenerator(systemClock);
export const BOB: AccountId = ids('acc');
export const ALICE: AccountId = ids('acc');
export const CAROL: AccountId = ids('acc');
export const DAVE: AccountId = ids('acc');
const GRANT = ids('grant');

interface FakeAccount {
  status: AccountStatus;
  systemRole: SystemRole;
  appRoles: string[];
}

/** A `RoleReader` on a map. A test changes an account in the map to change its roles. */
export class FakeRoles implements RoleReader {
  readonly accounts = new Map<AccountId, FakeAccount>();
  reads = 0;

  set(accountId: AccountId, account: Partial<FakeAccount>): void {
    this.accounts.set(accountId, { status: 'active', systemRole: 'member', appRoles: [], ...account });
  }

  async roles(accountId: AccountId) {
    this.reads += 1;
    const account = this.accounts.get(accountId);
    if (account === undefined) throw new ZelkovaError('not_found', 'The account does not exist.');
    return { kind: 'person' as const, ...account, appRoles: [...account.appRoles] };
  }

  async assignedAppRoles() {
    const counts = new Map<string, number>();
    for (const account of this.accounts.values()) {
      for (const role of account.appRoles) counts.set(role, (counts.get(role) ?? 0) + 1);
    }
    return counts;
  }
}

/** A `DeclaredPermissions` on a plain object. */
export function declared(map: Record<string, string[]>): DeclaredPermissions {
  const all = new Map(Object.entries(map) as [Permission, string[]][]);
  return { all: () => all };
}

/** A fake adapter binding. It records each call, and it can fail to open. */
export interface FakeBinding extends ConnectionBinding {
  opened: (string | null)[];
  closed: unknown[];
  /** Each call of the adapter instance. */
  calls: string[];
  /** If it is true, the next `open` fails. A test can change it. */
  failOpen: boolean;
}

/** The instance that a `FakeBinding` opens. */
export interface FakeInstance {
  adapter: string;
  credential: string | null;
  query(q: string): void;
}

export function fakeBinding(adapter: string, options: { secret?: string | null; failOpen?: boolean } = {}): FakeBinding {
  const binding: FakeBinding = {
    adapter,
    kind: 'fake',
    secret: options.secret === undefined ? `connection.${adapter}` : options.secret,
    opened: [],
    closed: [],
    calls: [],
    failOpen: options.failOpen === true,
    async open(credential): Promise<FakeInstance> {
      binding.opened.push(credential);
      if (binding.failOpen) throw new ZelkovaError('source_unavailable', `cannot reach ${adapter} with ${credential}`);
      return { adapter, credential, query: (q: string) => binding.calls.push(q) };
    },
    async close(instance) {
      binding.closed.push(instance);
    },
  };
  return binding;
}

/** A secret store on a map. */
export function fakeSecrets(values: Record<string, string>): AccessOptions['secrets'] {
  return {
    async use(name) {
      const value = values[name];
      if (value === undefined) throw new ZelkovaError('not_found', `The secret "${name}" does not exist.`, { secret: name });
      return value;
    },
  };
}

/** A secret store on a map, with change notices. `change` sets a value and calls each listener, as a reload does. */
export function changingSecrets(values: Record<string, string>): AccessOptions['secrets'] & {
  change(name: string, value: string): void;
} {
  const listeners = new Set<(name: string) => void>();
  return {
    ...fakeSecrets(values),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    change(name, value) {
      values[name] = value;
      for (const listener of listeners) listener(name);
    },
  };
}

export interface Fixture {
  access: RunningAccess;
  roles: FakeRoles;
  entries: NewLogEntry[];
  lines: Record<string, unknown>[];
}

/** Starts access management on fakes. */
export async function startAccess(
  options: Partial<AccessOptions> & Pick<AccessOptions, 'roles' | 'declared'>,
  roles = new FakeRoles(),
): Promise<Fixture> {
  const entries: NewLogEntry[] = [];
  const lines: Record<string, unknown>[] = [];
  const access = await createAccess({
    identity: roles,
    logger: { write: (entry) => entries.push(entry) },
    secrets: fakeSecrets({}),
    out: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    ...options,
  });
  return { access, roles, entries, lines };
}

export function sessionCaller(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

export function grantCaller(accountId: AccountId, scope: Permission[]): Caller {
  return {
    accountId,
    accountKind: 'person',
    via: { kind: 'grant', grantId: GRANT, clientName: 'Claude' },
    grantScope: new Set(scope),
  };
}

/** Returns the error that `promise` rejects with. Fails if it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<ZelkovaError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ZelkovaError) return error;
    throw error;
  }
  throw new Error('The promise resolved.');
}
