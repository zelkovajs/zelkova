/** One segment of a path template: a fixed text, or an input field with a fixed suffix. */
export type PathSegment = { literal: string } | { field: string; suffix: string };

/** A path template after the check at startup. */
export interface CompiledPath {
  segments: readonly PathSegment[];
  /** The input fields of the path, in order. */
  fields: readonly string[];
}

export type CompilePathResult = { ok: true; path: CompiledPath } | { ok: false; problems: string[] };

/** A path field: `:` and a name at the start of a segment, for example `:id` in `/customers/:id`. */
const FIELD = /^:([A-Za-z_][A-Za-z0-9_]*)(.*)$/;

/** Characters that a fixed part of a path must not hold. */
// eslint-disable-next-line no-control-regex -- the check refuses control characters.
const FORBIDDEN = /[?#\\\s\u0000-\u001f\u007f]/;

/**
 * Checks a path template such as `/customers/:id`, and finds its input fields.
 *
 * The template starts with `/`. It holds no query, no fragment, no backslash and no
 * `.` or `..` segment. Only a `:name` at the start of a segment is a field, so
 * `/v1/items:search` holds no field.
 */
export function compilePath(template: string): CompilePathResult {
  if (!template.startsWith('/')) return { ok: false, problems: [`The path "${template}" does not start with "/".`] };
  const problems: string[] = [];
  const segments: PathSegment[] = [];
  const fields: string[] = [];
  const parts = template.slice(1).split('/');
  parts.forEach((part, index) => {
    // A path can end with "/". Each other segment has a value.
    if (part === '' && index === parts.length - 1) {
      segments.push({ literal: '' });
      return;
    }
    if (part === '') {
      problems.push(`The path "${template}" has an empty segment.`);
      return;
    }
    const match = FIELD.exec(part);
    const literal = match === null ? part : match[2]!;
    if (FORBIDDEN.test(literal)) {
      problems.push(`The path "${template}" holds a query, a fragment, a backslash or a space. Use the query fields for a query.`);
      return;
    }
    if (match === null && isDotSegment(part)) {
      problems.push(`The path "${template}" has a "." or ".." segment.`);
      return;
    }
    if (match === null) {
      segments.push({ literal: part });
      return;
    }
    const field = match[1]!;
    if (fields.includes(field)) problems.push(`The path "${template}" names the field "${field}" two times.`);
    fields.push(field);
    segments.push({ field, suffix: literal });
  });
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, path: { segments, fields } };
}

/** True for a segment that a URL parser reads as `.` or `..`, also in a percent-encoded form. */
export function isDotSegment(segment: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return false;
  }
  return decoded === '.' || decoded === '..';
}

/**
 * Puts the input values into the path. Each value is URL-encoded, so a value cannot
 * add a segment, a query or a host.
 * @returns the path, or the name of the field that has no valid value.
 */
export function expandPath(path: CompiledPath, values: Readonly<Record<string, unknown>>): { ok: true; path: string } | { ok: false; field: string } {
  let result = '';
  for (const segment of path.segments) {
    if ('literal' in segment) {
      result += `/${segment.literal}`;
      continue;
    }
    const value = values[segment.field];
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
      return { ok: false, field: segment.field };
    }
    const text = String(value);
    const encoded = `${encodeURIComponent(text)}${segment.suffix}`;
    // An empty value removes the segment, and a dot segment moves the path up.
    if (text === '' || isDotSegment(encoded)) return { ok: false, field: segment.field };
    result += `/${encoded}`;
  }
  return { ok: true, path: result };
}
