import { AsyncLocalStorage } from 'node:async_hooks';
import type { AdapterLifecycle } from '@zelkovajs/adapter-kit/contracts';

import { ZelkovaError, isAdministrator, positiveDuration, standardOutput, systemClock, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Caller, Clock, ConnectionDescription, ConnectionGrants, Duration, ErrorCode, OutputLine, Permission, Timer, Timestamp } from '../contracts/index.js';
import type { RoleReader, SystemRole } from '../identity/index.js';
import type { Logger } from '../logger/index.js';
import { openCredentialSwap } from '../store/index.js';
import type { CredentialFailureStage, CredentialInstance, CredentialLease, CredentialSwap, SecretStore, StoreContribution } from '../store/index.js';

import { withAdapterSet } from './current.js';
import { SYSTEM_PERMISSIONS, checkRoles, grantsOf, namespaceOf } from './roles.js';
import type {
  AdapterSet,
  ConnectionBinding,
  ConnectionInfo,
  DeclaredPermissions,
  Explanation,
  RoleDefinition,
  RunningAccess,
} from './types.js';

/** The name of the store contribution of access management. */
export const ACCESS_MODULE = 'access';

/** The most characters of `meta.missing` in an `access.denied` entry. The entry `data` holds the full list. */
const MISSING_META_MAX = 256;

/**
 * The longest time that startup waits for the first open of an adapter. A host that
 * gives no answer holds an open until the connection timeout of the adapter (#690).
 */
const ADAPTER_OPEN_WAIT_MS = 5_000;

/** The longest time that the page of a data source waits for the grants. */
const GRANTS_WAIT_MS = 5_000;

/** The most grants in one response. A database can have thousands of tables. */
const GRANTS_MAX = 1_000;

/** The settings of access management. */
export interface AccessSettingsInput {
  /** `access.credentialDrainTimeout`: the longest time an old adapter stays open for its operations after a credential changes. */
  credentialDrainTimeout?: Duration;
}

export const ACCESS_SETTING_DEFAULTS = { credentialDrainTimeout: '30s' } as const satisfies Required<AccessSettingsInput>;

export interface AccessOptions {
  /** The roles file: the value of `defineRoles`. */
  roles: Readonly<Record<string, RoleDefinition>>;
  /** Every permission that a workflow, tool, operation or model declares. */
  declared: DeclaredPermissions;
  /** The read side of identity. Access management reads role assignments only through it. */
  identity: RoleReader;
  /** The logger, for the `access.denied` entries. */
  logger: Pick<Logger, 'write'>;
  /**
   * The secret store, for the connection credentials. With `onChange`, access
   * management opens a fresh adapter when the credential of a binding changes.
   */
  secrets: Pick<SecretStore, 'use'> & Partial<Pick<SecretStore, 'onChange'>>;
  /** Each outbound data and storage adapter. The default is no adapter. */
  bindings?: readonly ConnectionBinding[];
  /** The `access` section of the configuration. */
  settings?: AccessSettingsInput;
  clock?: Clock;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
}

/**
 * The store contribution of access management. It has no migrations. Its
 * `secretReferences` names the secret of each binding, so the store refuses to
 * delete a credential that an adapter uses. The store opens before access
 * management starts, so the application calls this function with the bindings.
 */
export function accessContribution(bindings: readonly ConnectionBinding[]): StoreContribution {
  return {
    module: ACCESS_MODULE,
    migrations: [],
    secretReferences() {
      const references: Record<string, string[]> = {};
      for (const binding of bindings) {
        if (binding.secret === null) continue;
        (references[binding.secret] ??= []).push(`adapter:${binding.adapter}`);
      }
      return references;
    },
  };
}

/** What identity says about an account, read once in each scope. */
interface RoleSnapshot {
  active: boolean;
  systemRole: SystemRole;
  appRoles: readonly string[];
}

/** The permissions of one caller, with the steps that made them. */
interface Resolution {
  /** The permissions that the caller would hold in a session, with no grant scope. */
  sessionPermissions: ReadonlySet<Permission>;
  effective: ReadonlySet<Permission>;
  fromRoles: Record<string, Permission[]>;
  sessionOnlyRemoved: Permission[];
  ignoredRoles: string[];
}

type PermissionCache = Map<AccountId, Promise<RoleSnapshot>>;

/** One adapter instance that `binding.open` made. The credential swap opens and closes it. */
interface BoundInstance extends CredentialInstance {
  value: unknown;
}

function boundInstance(binding: ConnectionBinding): BoundInstance {
  let opened = false;
  const bound: BoundInstance = {
    value: undefined,
    async open(credential) {
      bound.value = await binding.open(credential);
      opened = true;
    },
    async close() {
      // A binding that did not open made no instance, so it has nothing to close.
      if (opened) await binding.close(bound.value);
    },
  };
  return bound;
}

interface AdapterState {
  binding: ConnectionBinding;
  /** Set after the first open. Until then, the adapter is unavailable. */
  swap: CredentialSwap<BoundInstance> | undefined;
  lastErrorCode: ErrorCode | null;
  lastErrorAt: Timestamp | null;
  /** The `details.reason` of the last error, if it is a string. */
  lastErrorReason: string | null;
}

/**
 * Starts access management. It runs the startup checks of access management, and
 * opens each adapter.
 * @throws {ZelkovaError} with the code `invalid_input` if the checks of the roles file
 *   find a problem. `details.problems` lists each problem. The instance then does not start.
 */
export async function createAccess(options: AccessOptions): Promise<RunningAccess> {
  const clock = options.clock ?? systemClock;
  const out = options.out ?? standardOutput;
  const bindings = options.bindings ?? [];
  const { identity, logger, secrets } = options;

  // The checks of the roles file.
  const { problems, warnings } = checkRoles(options.roles, options.declared);
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (seen.has(binding.adapter)) problems.push(`Two connection bindings have the adapter name "${binding.adapter}".`);
    seen.add(binding.adapter);
  }
  if (problems.length > 0) {
    throw new ZelkovaError('invalid_input', `The roles file has problems:\n- ${problems.join('\n- ')}`, { problems });
  }
  for (const warning of warnings) writeLine(out, 'access', 'warn', warning);

  const roles = new Map<string, RoleDefinition>(Object.entries(options.roles));

  // Each assigned role that the roles file does not define.
  const assigned = await identity.assignedAppRoles();
  for (const [role, accounts] of assigned) {
    if (roles.has(role)) continue;
    writeLine(out, 'access', 'warn', 'The roles file does not define an assigned role. Access management ignores the role.', {
      role,
      accounts,
    });
  }

  // Read each credential and open each adapter. Startup waits at most
  // ADAPTER_OPEN_WAIT_MS for the opens. An adapter whose open has not ended then is
  // unavailable until the open ends. A change of a credential later opens a fresh
  // adapter.
  const drainTimeoutMs = positiveDuration(
    'access.credentialDrainTimeout',
    options.settings?.credentialDrainTimeout ?? ACCESS_SETTING_DEFAULTS.credentialDrainTimeout,
  );
  const failure = (state: AdapterState) => (stage: CredentialFailureStage, error: unknown, replacing: boolean): void => {
    // The message of the error can hold the credential, so the line holds the code and the reason only.
    const { code, details } = toZelkovaError(error);
    const reason = typeof details?.reason === 'string' ? details.reason : null;
    const fields = { adapter: state.binding.adapter, secret: state.binding.secret, errorCode: code, ...(reason !== null ? { reason } : {}) };
    if (stage === 'close') {
      writeLine(out, 'access', 'error', 'An adapter did not close.', fields);
      return;
    }
    state.lastErrorCode = code;
    state.lastErrorReason = reason;
    state.lastErrorAt = clock.now().toISOString();
    const keeps = replacing && state.swap?.available === true;
    const message =
      stage === 'secret'
        ? 'Access management cannot read the credential of an adapter.'
        : replacing
          ? 'An adapter did not open with the new credential.'
          : 'An adapter did not open.';
    writeLine(out, 'access', 'error', `${message} ${keeps ? 'The adapter keeps its current instance.' : 'The adapter is unavailable.'}`, fields);
  };
  const adapters = new Map<string, AdapterState>();
  const changedAtStartup = new Set<string>();
  let opened = false;
  const replaceAdapters = (name: string): void => {
    for (const state of adapters.values()) {
      if (state.binding.secret === name) void state.swap?.replace();
    }
  };
  const unsubscribe = secrets.onChange?.((name) => {
    if (opened) replaceAdapters(name);
    else changedAtStartup.add(name);
  });
  await Promise.all(
    bindings.map(async (binding) => {
      const state: AdapterState = { binding, swap: undefined, lastErrorCode: null, lastErrorAt: null, lastErrorReason: null };
      adapters.set(binding.adapter, state);
      state.swap = await openCredentialSwap<BoundInstance>({
        secret: binding.secret ?? undefined,
        secrets,
        create: () => boundInstance(binding),
        drainTimeoutMs,
        clock,
        firstOpenWaitMs: ADAPTER_OPEN_WAIT_MS,
        onFailure: failure(state),
      });
      // An open that still runs after the wait gives no failure line, so this line tells the operator.
      if (!state.swap.available && state.lastErrorCode === null) {
        writeLine(out, 'access', 'warn', `An adapter did not open in ${ADAPTER_OPEN_WAIT_MS / 1000} seconds. The adapter is unavailable until the open ends.`, {
          adapter: binding.adapter,
        });
      }
    }),
  );
  // A change can arrive while the adapters open. Each such adapter reads its credential again.
  opened = true;
  for (const name of changedAtStartup) replaceAdapters(name);

  const storage = new AsyncLocalStorage<PermissionCache>();

  const snapshotOf = (accountId: AccountId): Promise<RoleSnapshot> => {
    const cache = storage.getStore();
    if (cache === undefined) {
      return Promise.reject(
        new ZelkovaError('internal', 'Access management computed permissions outside a scope. Wrap the request in access.scope.'),
      );
    }
    let snapshot = cache.get(accountId);
    if (snapshot === undefined) {
      snapshot = readSnapshot(identity, accountId);
      cache.set(accountId, snapshot);
      // A failed read does not stay in the cache, so the next call reads again.
      snapshot.catch(() => cache.delete(accountId));
    }
    return snapshot;
  };

  const resolve = async (caller: Caller): Promise<Resolution> => {
    const snapshot = await snapshotOf(caller.accountId);
    const fromRoles: Record<string, Permission[]> = {};
    const ignoredRoles: string[] = [];
    const union = new Set<Permission>();
    if (snapshot.active) {
      const system = SYSTEM_PERMISSIONS[snapshot.systemRole] ?? [];
      if (system.length > 0) fromRoles[snapshot.systemRole] = [...system];
      for (const role of snapshot.appRoles) {
        const definition = roles.get(role);
        if (definition === undefined) {
          ignoredRoles.push(role);
          continue;
        }
        fromRoles[role] = [...grantsOf(definition)];
      }
      for (const grants of Object.values(fromRoles)) for (const p of grants) union.add(p);
    } else {
      ignoredRoles.push(...snapshot.appRoles.filter((role) => !roles.has(role)));
    }

    const sessionOnlyRemoved: Permission[] = [];
    let effective = new Set(union);
    if (caller.via.kind !== 'session') {
      for (const p of union) {
        if (namespaceOf(p) === 'zelkova') {
          effective.delete(p);
          sessionOnlyRemoved.push(p);
        }
      }
    }
    if (caller.grantScope !== undefined) {
      const scope = caller.grantScope;
      effective = new Set([...effective].filter((p) => scope.has(p)));
    }
    return { sessionPermissions: union, effective, fromRoles, sessionOnlyRemoved: sessionOnlyRemoved.sort(), ignoredRoles };
  };

  /** Writes the `access.denied` entry, then throws `permission_denied`. `missing` is undefined for the administrator check. */
  const deny = (caller: Caller, attempt: string | undefined, sessionRequired: boolean, missing?: Permission[]): never => {
    const details: Record<string, unknown> = missing !== undefined ? { missing } : {};
    if (sessionRequired) details.reason = 'session_required';

    const meta: Record<string, string> = {
      ...(missing !== undefined ? { missing: missing.join(' ').slice(0, MISSING_META_MAX) } : {}),
      via: caller.via.kind,
    };
    if (sessionRequired) meta.reason = 'session_required';
    logger.write({
      kind: 'access.denied',
      accountId: caller.accountId,
      outcome: 'error',
      errorCode: 'permission_denied',
      ...(attempt !== undefined ? { name: attempt } : {}),
      meta,
      ...(missing !== undefined ? { data: { missing } } : {}),
    });
    throw new ZelkovaError(
      'permission_denied',
      sessionRequired
        ? 'The caller holds this permission only in a signed-in session.'
        : missing !== undefined
          ? 'The caller does not have the permissions that this action needs.'
          : 'Only an administrator can do this action.',
      Object.keys(details).length > 0 ? details : undefined,
    );
  };

  const requirePermissions = async (
    caller: Caller,
    permissions: readonly Permission[],
    attempt: string | undefined,
  ): Promise<void> => {
    const resolution = await resolve(caller);
    const missing = [...new Set(permissions)].filter((p) => !resolution.effective.has(p));
    if (missing.length === 0) return;

    const sessionRequired =
      caller.via.kind !== 'session' &&
      missing.some((p) => namespaceOf(p) === 'zelkova' && resolution.sessionPermissions.has(p));
    deny(caller, attempt, sessionRequired, missing);
  };

  const contribution = accessContribution(bindings);

  const connectionInfo = (state: AdapterState): ConnectionInfo => ({
    adapter: state.binding.adapter,
    kind: state.binding.kind,
    secret: state.binding.secret,
    status: state.swap?.available === true ? 'available' : 'unavailable',
    lastErrorCode: state.lastErrorCode,
    lastErrorAt: state.lastErrorAt,
  });

  const describeConnection = (state: AdapterState): ConnectionDescription => {
    try {
      const described = state.binding.describe?.(state.swap?.current()?.value);
      if (described !== undefined) return described;
    } catch {
      // The constructor refused the configuration. The status and the last error show that problem.
    }
    return { type: null, source: null, operations: null };
  };

  /** Reads the grants on a lease, so a credential change does not close the instance during the read. */
  const readGrants = async (state: AdapterState): Promise<ConnectionGrants> => {
    const lease = state.swap?.acquire();
    if (lease === undefined) return { status: 'failed', errorCode: 'source_unavailable' };
    const controller = new AbortController();
    let timer: Timer | undefined;
    try {
      const adapter = lease.instance.value as Partial<AdapterLifecycle> | undefined;
      if (typeof adapter?.grants !== 'function') return { status: 'unsupported' };
      // The race ends the wait also for an adapter that does not obey the signal.
      const late = new Promise<never>((_resolve, reject) => {
        timer = clock.setTimeout(() => {
          reject(new ZelkovaError('timeout', 'The source did not give the grants in time.'));
          controller.abort();
        }, GRANTS_WAIT_MS);
      });
      const items = await Promise.race([late, adapter.grants({ signal: controller.signal })]);
      return {
        status: 'read',
        items: items.slice(0, GRANTS_MAX).map(({ name, rights, note }) => ({ name, rights: [...rights], note: note ?? null })),
        truncated: items.length > GRANTS_MAX,
      };
    } catch (error) {
      return { status: 'failed', errorCode: toZelkovaError(error).code };
    } finally {
      timer?.cancel();
      lease.release();
    }
  };

  return {
    scope(fn) {
      return storage.run(new Map(), fn);
    },

    async effectivePermissions(caller) {
      return (await resolve(caller)).effective;
    },

    require(caller, permissions, requireOptions) {
      return requirePermissions(caller, permissions, requireOptions?.attempt);
    },

    async requireAdministrator(caller, requireOptions) {
      const resolution = await resolve(caller);
      if (isAdministrator(resolution.effective)) return;
      deny(caller, requireOptions?.attempt, caller.via.kind !== 'session' && isAdministrator(resolution.sessionPermissions));
    },

    async operation(caller, op, fn) {
      await requirePermissions(caller, op.requires, `operation:${op.context}.${op.operation}`);
      const declared = new Set(op.adapters);
      // The operation holds a lease on each adapter until it ends. So a running
      // operation finishes on the old instance after a credential change.
      const leases = new Map<string, CredentialLease<BoundInstance>>();
      const release = (): void => {
        for (const lease of leases.values()) lease.release();
      };
      for (const name of declared) {
        const state = adapters.get(name);
        if (state === undefined) {
          release();
          throw new ZelkovaError('internal', `The context "${op.context}" declares the adapter "${name}", which has no binding.`, {
            source: name,
          });
        }
        const lease = state.swap?.acquire();
        if (lease === undefined) {
          release();
          throw new ZelkovaError('source_unavailable', `The adapter "${name}" is unavailable.`, { source: name });
        }
        leases.set(name, lease);
      }
      const set: AdapterSet = {
        get<T>(name: string): T {
          if (!declared.has(name)) {
            throw new ZelkovaError(
              'internal',
              `The context "${op.context}" did not declare the adapter "${name}".`,
              { context: op.context, adapter: name },
            );
          }
          return leases.get(name)?.instance.value as T;
        },
      };
      try {
        return await withAdapterSet(set, fn, caller);
      } finally {
        release();
      }
    },

    async mayAnswer(caller, rule, starter) {
      // An approval comes from a person: a session or a chat service adapter. A client grant
      // can be a model, so it cannot approve the call that it made.
      if (rule.humanOnly === true && !isHuman(caller)) return false;
      if ('starter' in rule) {
        if (caller.accountId !== starter) return false;
        return (await snapshotOf(caller.accountId)).active;
      }
      // The re-login wait of a browser connection: only that account, also when it did not start the run.
      if ('account' in rule) {
        if (caller.accountId !== rule.account) return false;
        return (await snapshotOf(caller.accountId)).active;
      }
      if (rule.excludeStarter === true && caller.accountId === starter) return false;
      // `zelkova:runs-all` does not let an administrator answer, so only the permission of the rule counts.
      return (await resolve(caller)).effective.has(rule.permission);
    },

    async explain(caller): Promise<Explanation> {
      const resolution = await resolve(caller);
      return {
        permissions: [...resolution.effective].sort(),
        fromRoles: resolution.fromRoles,
        narrowedByGrant: caller.grantScope !== undefined,
        sessionOnlyRemoved: resolution.sessionOnlyRemoved,
        ignoredRoles: resolution.ignoredRoles,
      };
    },

    roles() {
      return roles;
    },

    connections(): ConnectionInfo[] {
      return [...adapters.values()].map(connectionInfo);
    },

    async connectionDetails(name) {
      const state = adapters.get(name);
      if (state === undefined) throw new ZelkovaError('not_found', `The application has no adapter "${name}".`);
      const grants = await readGrants(state);
      return { ...connectionInfo(state), ...describeConnection(state), grants };
    },

    store: contribution,

    pendingMigrations() {
      return [...adapters.values()]
        .filter((state) => {
          const instance = state.swap?.current()?.value as Partial<AdapterLifecycle> | undefined;
          // An open adapter reports the missing migrations that a call found.
          if (instance !== undefined) return (instance.pendingMigrations?.().length ?? 0) > 0;
          return state.lastErrorReason === 'pending_migrations';
        })
        .map((state) => state.binding.adapter);
    },

    async close() {
      unsubscribe?.();
      // A close failure goes to `failure`, which writes the line.
      await Promise.all([...adapters.values()].map((state) => state.swap?.close()));
    },
  };
}

/** Tells if a person sent the request: a person account through a session or a chat service adapter. */
function isHuman(caller: Caller): boolean {
  return caller.accountKind === 'person' && (caller.via.kind === 'session' || caller.via.kind === 'adapter');
}

/**
 * Reads the roles of an account from identity. An account that does not exist has
 * no permissions, the same as a suspended account.
 */
async function readSnapshot(identity: RoleReader, accountId: AccountId): Promise<RoleSnapshot> {
  try {
    const r = await identity.roles(accountId);
    return { active: r.status === 'active', systemRole: r.systemRole, appRoles: r.appRoles };
  } catch (error) {
    if (error instanceof ZelkovaError && error.code === 'not_found') {
      return { active: false, systemRole: 'member', appRoles: [] };
    }
    throw error;
  }
}
