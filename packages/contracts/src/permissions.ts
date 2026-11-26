import type { Caller } from './request.js';

export type Permission = `${string}:${string}`; // matches ^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$

/** The pattern that each permission string matches: `<namespace>:<action>`. */
export const PERMISSION_PATTERN = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

/** Returns true if the value matches `PERMISSION_PATTERN`. */
export function isPermission(value: string): value is Permission {
  return PERMISSION_PATTERN.test(value);
}

export interface AccessCheck {
  /** Effective permissions for this caller, cached per request. */
  effectivePermissions(caller: Caller): Promise<ReadonlySet<Permission>>;
  /** Resolves if the caller holds every permission; otherwise throws ZelkovaError('permission_denied'). */
  require(caller: Caller, permissions: readonly Permission[]): Promise<void>;
}
