import type { ConfigSource, Configuration, Environment } from '@zelkovajs/core';

/** The text that `zelkova config` prints in place of a secret value. */
export const SECRET_PLACEHOLDER = '<secret>';

/**
 * The variables that only the environment sets. `loadConfig` does not read them, so
 * the command reads them from the environment. `secret: 'always'` hides the whole
 * value. `secret: 'url'` hides the password of a URL.
 */
const ENVIRONMENT_ONLY: ReadonlyArray<{ variable: string; secret?: 'always' | 'url' }> = [
  { variable: 'ZELKOVA_CONFIG' },
  { variable: 'ZELKOVA_APP_VERSION' },
  { variable: 'ZELKOVA_INSTANCE_ID' },
  { variable: 'ZELKOVA_DATABASE_URL', secret: 'url' },
  { variable: 'ZELKOVA_MASTER_KEY_PROVIDER' },
  { variable: 'ZELKOVA_MASTER_KEY', secret: 'always' },
  { variable: 'ZELKOVA_MASTER_KEY_REF' },
];

/**
 * The lines of `zelkova config`: each value of the configuration in effect and its
 * source, and then each variable that only the environment sets. The function reads
 * the sections from the configuration, so a new section needs no change here.
 *
 * The rule for a secret: configuration never holds a secret value, because
 * `loadConfig` refuses one. A key such as `clientSecret` holds a secret name, and
 * the function prints the name. The function hides the master key, and the password
 * of each URL, in the configuration and in the environment.
 */
export function describeConfig(config: Configuration, env: Environment): string[] {
  const rows: Array<[string, string, string]> = [];
  for (const path of leafPaths(config.values).sort()) {
    rows.push([path, formatValue(config.get(path)), sourceText(config.source(path))]);
  }
  const lines = [`Configuration file: ${config.file ?? 'none. The defaults and the environment give each value.'}`, ''];
  lines.push(...table(['Setting', 'Value', 'Source'], rows));

  const envRows: Array<[string, string, string]> = [];
  for (const { variable, secret } of ENVIRONMENT_ONLY) {
    const raw = env[variable];
    if (raw === undefined || raw === '') {
      envRows.push([variable, '(not set)', '']);
      continue;
    }
    const shown = secret === 'always' ? SECRET_PLACEHOLDER : secret === 'url' ? hideUrlPassword(raw, true) : raw;
    envRows.push([variable, shown, 'environment']);
  }
  lines.push('', ...table(['Environment only', 'Value', 'Source'], envRows));
  return lines;
}

function sourceText(source: ConfigSource | undefined): string {
  switch (source?.kind) {
    case 'file':
      return `file ${source.file}`;
    case 'env':
      return `environment ${source.variable}`;
    default:
      return 'default';
  }
}

/** A value as JSON, with the password of each URL hidden. */
function formatValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(hideUrlPassword(value, false));
  if (Array.isArray(value)) return JSON.stringify(value.map((item) => (typeof item === 'string' ? hideUrlPassword(item, false) : item)));
  return JSON.stringify(value) ?? String(value);
}

const SECRET_PARAM = /password|secret|token|key/i;

/**
 * Replaces the password of a URL, such as `postgres://user:pass@host/db`, with the
 * placeholder. It also replaces the value of each query parameter with a name such
 * as `password` or `sslkey`. If `strict` is true and the value is not a URL, the whole
 * value becomes the placeholder, because the value can hold a password in a different form.
 */
function hideUrlPassword(value: string, strict: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return strict ? SECRET_PLACEHOLDER : value;
  }
  const params = [...url.searchParams.keys()].filter((name) => SECRET_PARAM.test(name));
  if (url.password === '' && params.length === 0) return value;
  // `URL` encodes `<` and `>`, so the function builds the text itself.
  const auth = url.username === '' && url.password === '' ? '' : `${url.username}${url.password === '' ? '' : `:${SECRET_PLACEHOLDER}`}@`;
  const query = [...url.searchParams]
    .map(([name, item]) => `${encodeURIComponent(name)}=${SECRET_PARAM.test(name) ? SECRET_PLACEHOLDER : encodeURIComponent(item)}`)
    .join('&');
  return `${url.protocol}//${auth}${url.host}${url.pathname}${query === '' ? '' : `?${query}`}${url.hash}`;
}

/** Each dotted path to a value that is not a plain object. An array is one value. */
function leafPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return prefix === '' ? [] : [prefix];
  const entries = Object.entries(value);
  if (entries.length === 0) return prefix === '' ? [] : [prefix];
  return entries.flatMap(([key, item]) => leafPaths(item, prefix === '' ? key : `${prefix}.${key}`));
}

/** The rows in columns, with two spaces between the columns. */
function table(header: [string, string, string], rows: ReadonlyArray<[string, string, string]>): string[] {
  const all = [header, ...rows];
  const width = (column: number): number => Math.max(...all.map((row) => row[column]!.length));
  const first = width(0);
  const second = width(1);
  return all.map(([a, b, c]) => (c === '' ? `${a.padEnd(first)}  ${b}` : `${a.padEnd(first)}  ${b.padEnd(second)}  ${c}`).trimEnd());
}
