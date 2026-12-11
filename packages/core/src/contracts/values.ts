import type { LogKind } from './log.js';
import type { Permission } from './permissions.js';
import type { BudgetScope, RunStatus, SystemRole } from './views.js';

// The values of the `/v1` API that a console needs. The default console bundles this
// module, so it holds only constants. Keep each import type-only: a value import adds
// its module to the console bundle. The module that uses each value exports it again,
// so its public name does not change.

/** Each run status, in the order of the check constraint on `runs.status`. The runtime owns it. */
export const RUN_STATUSES = [
  'queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled',
] as const satisfies readonly RunStatus[];

/** The statuses after which a run does not change again. The runtime owns it. */
export const FINISHED_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

/**
 * The cancel reasons that Zelkova gives. A caller who cancels a run can give a reason of
 * its own, so `RunView.cancelReason` can hold a different string. The runtime owns it.
 */
export const CANCEL_REASONS = ['user', 'admin', 'account-suspended', 'upgrade', 'keys-reset'] as const;

/** A cancel reason that Zelkova gives. */
export type CancelReason = (typeof CANCEL_REASONS)[number];

/** Each log kind of the core contracts. The logger owns it. */
export const LOG_KINDS = [
  'request', 'run.state', 'step', 'tool.call', 'model.call', 'wait', 'access.denied', 'admin', 'conflict',
] as const satisfies readonly LogKind[];

/** The permission that lets a caller in a session read each log entry. The logger owns it. */
export const LOGS_PERMISSION = 'zelkova:logs' as const;

/** The permission to invite, list, suspend and reactivate accounts. Identity owns it. */
export const ACCOUNTS_PERMISSION: Permission = 'zelkova:accounts';

/** The permission to assign and remove application roles, and to read the roles. Identity owns it. */
export const ROLES_PERMISSION: Permission = 'zelkova:roles';

/** The permission to change a system role, and to act on an `admin` or `owner` account. Only owners hold it. Identity owns it. */
export const ADMINS_PERMISSION: Permission = 'zelkova:admins';

/** The permission to register, rotate and revoke chat service adapters. Identity owns it. */
export const ADAPTERS_PERMISSION: Permission = 'zelkova:adapters';

/** The permission of each method of `SchedulerAdmin`. The scheduler owns it. */
export const SCHEDULES_PERMISSION: Permission = 'zelkova:schedules';

/** The permission of `/v1/admin/secrets`. The system store owns it. */
export const SECRETS_PERMISSION = 'zelkova:secrets' as const;

/** The permission of the model administration: `/v1/admin/models`, `/v1/admin/budgets` and `/v1/admin/usage`. The LLM provider owns it. */
export const MODELS_PERMISSION = 'zelkova:models' as const;

/** The scopes of a model budget. The LLM provider owns it. */
export const BUDGET_SCOPES: readonly BudgetScope[] = ['account', 'workflow', 'run'];

/** The highest limit of a model budget: the largest value of `numeric(12,2)`. The LLM provider owns it. */
export const BUDGET_LIMIT_MAX = 9_999_999_999.99;

/** The groups of the model usage report. The LLM provider owns it. */
export const USAGE_GROUPS = ['account', 'workflow', 'model'] as const;

/**
 * The names of the system roles, from the lowest to the highest. An application role
 * cannot use one. Access management owns it.
 */
export const SYSTEM_ROLES: readonly SystemRole[] = ['member', 'admin', 'owner'];

/**
 * True if the permissions hold at least one `zelkova:` permission. Such a caller is an
 * administrator, for example for `GET /v1/admin/contexts`. Only system roles grant these permissions.
 */
export function isAdministrator(permissions: Iterable<string>): boolean {
  for (const permission of permissions) if (permission.startsWith('zelkova:')) return true;
  return false;
}

/** The response header that carries the request ID. The web server owns it. */
export const REQUEST_ID_HEADER = 'Zelkova-Request-Id';

// The typecheck fails if a list above does not hold each member of its type.
type Missing<Union, List extends readonly unknown[]> = Exclude<Union, List[number]>;
const allRunStatuses: [Missing<RunStatus, typeof RUN_STATUSES>] extends [never] ? true : never = true;
const allLogKinds: [Missing<LogKind, typeof LOG_KINDS>] extends [never] ? true : never = true;
void allRunStatuses;
void allLogKinds;
