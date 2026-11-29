/**
 * The pattern for a workflow, tool, context, adapter, model or role name.
 * Each name is unique within its kind.
 */
export const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** Returns true if the value matches `NAME_PATTERN`. */
export function isValidName(value: string): boolean {
  return NAME_PATTERN.test(value);
}

/**
 * The pattern for the name of a stored secret, such as `connection.crm-db` or
 * `identity.link.slack`. The name has one or more parts with a dot between them.
 * Each part matches `NAME_PATTERN`.
 */
export const SECRET_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}(?:\.[a-z][a-z0-9_-]{0,62})*$/;

/** Returns true if the value matches `SECRET_NAME_PATTERN`. */
export function isSecretName(value: string): boolean {
  return SECRET_NAME_PATTERN.test(value);
}
