/** The SQL of one operation after the adapter compiled its `:name` parameters. */
export interface CompiledSql {
  /** The SQL with numbered parameters: `$1`, `$2` and so on. */
  text: string;
  /** The input key of each numbered parameter. `names[0]` is the key of `$1`. */
  names: readonly string[];
}

export type CompileResult = { ok: true; sql: CompiledSql } | { ok: false; problems: string[] };

const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$]/;

/**
 * Compiles the `:name` parameters of one SQL statement to numbered parameters.
 *
 * The function skips string literals, quoted identifiers, dollar-quoted strings,
 * comments and `::` casts. Each name must be in `keys`. Two uses of one name get one
 * number. The function refuses a numbered parameter such as `$1`, and it refuses a
 * second statement after a semicolon.
 */
export function compileSql(sql: string, keys: ReadonlySet<string>): CompileResult {
  const problems: string[] = [];
  const names: string[] = [];
  const numbers = new Map<string, number>();
  let text = '';
  let i = 0;

  const isIdentifierPart = (index: number): boolean => index >= 0 && IDENTIFIER_PART.test(sql[index] ?? '');

  while (i < sql.length) {
    const char = sql[i]!;
    const next = sql[i + 1];

    // A string literal. An `E'...'` literal can hold backslash escapes.
    if (char === "'") {
      const escapes = (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !isIdentifierPart(i - 2);
      const end = endOfQuoted(sql, i, "'", escapes);
      if (end < 0) {
        problems.push('The SQL has a string literal with no end.');
        break;
      }
      text += sql.slice(i, end);
      i = end;
      continue;
    }

    // A quoted identifier.
    if (char === '"') {
      const end = endOfQuoted(sql, i, '"', false);
      if (end < 0) {
        problems.push('The SQL has a quoted identifier with no end.');
        break;
      }
      text += sql.slice(i, end);
      i = end;
      continue;
    }

    // A line comment.
    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? sql.length : end;
      text += sql.slice(i, stop);
      i = stop;
      continue;
    }

    // A block comment. PostgreSQL lets block comments nest.
    if (char === '/' && next === '*') {
      const end = endOfBlockComment(sql, i);
      if (end < 0) {
        problems.push('The SQL has a block comment with no end.');
        break;
      }
      text += sql.slice(i, end);
      i = end;
      continue;
    }

    if (char === '$' && !isIdentifierPart(i - 1)) {
      // A numbered parameter.
      if (next !== undefined && /[0-9]/.test(next)) {
        problems.push('The SQL has a numbered parameter such as $1. Write each parameter as :name.');
        i += 2;
        continue;
      }
      // A dollar-quoted string: $$...$$ or $tag$...$tag$.
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag !== undefined) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close < 0) {
          problems.push('The SQL has a dollar-quoted string with no end.');
          break;
        }
        const end = close + tag.length;
        text += sql.slice(i, end);
        i = end;
        continue;
      }
    }

    // A cast such as `::int`.
    if (char === ':' && next === ':') {
      text += '::';
      i += 2;
      continue;
    }

    // A parameter.
    if (char === ':' && next !== undefined && IDENTIFIER_START.test(next)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end += 1;
      const name = sql.slice(i + 1, end);
      if (!keys.has(name)) {
        problems.push(`The SQL uses the parameter ":${name}", and the input schema has no key "${name}".`);
      }
      let number = numbers.get(name);
      if (number === undefined) {
        names.push(name);
        number = names.length;
        numbers.set(name, number);
      }
      text += `$${number}`;
      i = end;
      continue;
    }

    // A semicolon ends the statement. Only white space and comments can follow it.
    if (char === ';') {
      if (!onlyCommentsFrom(sql, i + 1)) {
        problems.push('The SQL holds more than one statement. Write one statement for each operation.');
      }
      break;
    }

    text += char;
    i += 1;
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, sql: { text: text.trimEnd(), names } };
}

/** Returns true when the text from `start` holds only white space and comments. */
function onlyCommentsFrom(sql: string, start: number): boolean {
  let i = start;
  while (i < sql.length) {
    if (/\s/.test(sql[i]!)) {
      i += 1;
    } else if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
    } else if (sql.startsWith('/*', i)) {
      const end = endOfBlockComment(sql, i);
      if (end < 0) return false;
      i = end;
    } else {
      return false;
    }
  }
  return true;
}

/** Returns the index after the closing quote, or -1. A doubled quote is part of the text. */
function endOfQuoted(sql: string, start: number, quote: string, escapes: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    const char = sql[i];
    if (escapes && char === '\\') {
      i += 2;
      continue;
    }
    if (char === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** Returns the index after the end of a block comment that can nest, or -1. */
function endOfBlockComment(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth += 1;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else {
      i += 1;
    }
  }
  return -1;
}
