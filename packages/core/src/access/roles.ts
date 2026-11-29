import { isPermission, isValidName } from '../contracts/index.js';
import type { Permission } from '../contracts/index.js';
import type { SystemRole } from '../identity/index.js';

import type { DeclaredPermissions, RoleDefinition } from './types.js';

/** Declares the application roles. The function returns its argument, so the types stay exact. */
export function defineRoles<const R extends Record<string, RoleDefinition>>(roles: R): R {
  return roles;
}

/** The names of the system roles. An application role cannot use one. */
export const SYSTEM_ROLES: readonly SystemRole[] = ['owner', 'admin', 'member'];

const ADMIN_PERMISSIONS: readonly Permission[] = [
  'zelkova:accounts', 'zelkova:roles', 'zelkova:schedules', 'zelkova:adapters',
  'zelkova:models', 'zelkova:secrets', 'zelkova:runs-all', 'zelkova:logs',
];

/** The built-in permissions of each system role. Only the system roles grant `zelkova:` permissions. */
export const SYSTEM_PERMISSIONS: { readonly [R in SystemRole]: readonly Permission[] } = {
  member: [],
  admin: ADMIN_PERMISSIONS,
  owner: [...ADMIN_PERMISSIONS, 'zelkova:admins'],
};

/** The grants of a role definition, in either form. */
export function grantsOf(definition: RoleDefinition): readonly Permission[] {
  return isGrantList(definition) ? definition : definition.grants;
}

/** The description of a role definition, or `null`. */
export function descriptionOf(definition: RoleDefinition): string | null {
  return isGrantList(definition) ? null : (definition.description ?? null);
}

function isGrantList(definition: RoleDefinition): definition is readonly Permission[] {
  return Array.isArray(definition);
}

/** The namespace of a permission: the part before the colon. */
export function namespaceOf(permission: Permission): string {
  return permission.slice(0, permission.indexOf(':'));
}

/** The result of the startup checks 1 to 3. */
export interface RoleCheck {
  /** If this list is not empty, the instance does not start. */
  problems: string[];
  /** The instance starts, and it reports each warning. */
  warnings: string[];
}

/**
 * Runs the startup checks 1 to 3 of SPECS.md, section "Access management", part
 * "4. Behavior". It finds every problem, not only the first.
 */
export function checkRoles(roles: Readonly<Record<string, RoleDefinition>>, declared: DeclaredPermissions): RoleCheck {
  const problems: string[] = [];
  const warnings: string[] = [];
  const declaredMap = declared.all();
  const granted = new Set<string>();

  // Check 1: the role names and the form of each grant.
  for (const [name, definition] of Object.entries(roles)) {
    if (!isValidName(name)) {
      problems.push(`The role "${name}" does not match the name pattern ^[a-z][a-z0-9_-]{0,62}$.`);
    } else if ((SYSTEM_ROLES as readonly string[]).includes(name)) {
      problems.push(`The role "${name}" has the name of a system role. Use a different name.`);
    }
    const grants: unknown = Array.isArray(definition) ? definition : (definition as { grants?: unknown } | null)?.grants;
    if (!Array.isArray(grants)) {
      problems.push(`The role "${name}" has no list of grants.`);
      continue;
    }
    for (const grant of grants as unknown[]) {
      if (typeof grant !== 'string' || !isPermission(grant)) {
        problems.push(`The role "${name}" grants "${String(grant)}", which is not a valid permission.`);
        continue;
      }
      if (namespaceOf(grant) === 'zelkova') {
        problems.push(`The role "${name}" grants "${grant}". Only the system roles grant zelkova: permissions.`);
        continue;
      }
      granted.add(grant);
      // Check 2: each grant has a declaration.
      if (!declaredMap.has(grant)) {
        problems.push(`The role "${name}" grants "${grant}", but no workflow, tool, operation or model declares it.`);
      }
    }
  }

  // Check 3: each declared permission has a role that grants it.
  for (const [permission, users] of declaredMap) {
    if (granted.has(permission)) continue;
    const namespace = namespaceOf(permission);
    if (namespace === 'zelkova') {
      if (!SYSTEM_PERMISSIONS.owner.includes(permission)) {
        problems.push(`No system role grants "${permission}", which ${users.join(', ') || 'an unnamed user'} declares.`);
      }
      continue;
    }
    const message = `No role grants "${permission}", which ${users.join(', ') || 'an unnamed user'} declares.`;
    if (namespace === 'model') warnings.push(message);
    else problems.push(message);
  }
  return { problems, warnings };
}
