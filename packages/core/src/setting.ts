/** The value that `setting` returns. Startup replaces it with the configuration value. */
export class SettingRef {
  constructor(readonly path: `app.${string}`) {}
}

/**
 * A value read from configuration at startup, so that one application module serves
 * each environment. Use it in the config of an adapter or a model:
 * `host: setting('app.crm.host')`.
 */
export function setting<T = string>(path: `app.${string}`): T {
  return new SettingRef(path) as unknown as T;
}

/**
 * Returns a copy of `value` with each `setting(...)` replaced by its configuration
 * value. It walks plain objects and arrays only, so a zod schema or a class instance in
 * the config stays as it is. Each setting that is not set adds a problem that names
 * `owner`, for example `the adapter "crm-db"`.
 */
export function resolveSettingRefs(
  value: unknown,
  read: (path: string) => unknown,
  owner: string,
  problems: string[],
): unknown {
  if (value instanceof SettingRef) {
    const resolved = read(value.path);
    if (resolved === undefined) {
      problems.push(`${owner} asks for setting('${value.path}'), which the configuration does not set.`);
    }
    return resolved;
  }
  if (Array.isArray(value)) return value.map((item) => resolveSettingRefs(item, read, owner, problems));
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = resolveSettingRefs(item, read, owner, problems);
    return copy;
  }
  return value;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
