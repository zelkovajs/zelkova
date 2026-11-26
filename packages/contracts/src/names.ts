/**
 * The pattern for a workflow, tool, context, adapter, model or role name.
 * Each name is unique within its kind.
 */
export const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** Returns true if the value matches `NAME_PATTERN`. */
export function isValidName(value: string): boolean {
  return NAME_PATTERN.test(value);
}
