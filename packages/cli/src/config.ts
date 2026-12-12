import { leafPaths } from '@zelkovajs/core';
import type { ConfigSource, Configuration, Environment } from '@zelkovajs/core';

/** The text that `zelkova config` prints in place of a secret value. */
export const SECRET_PLACEHOLDER = '<secret>';

/** A variable that only the environment sets. */
export interface EnvironmentVariable {
  variable: string;
  /** `always` hides the whole value. `url` hides the password of a URL. */
  secret?: 'always' | 'url';
  /** What the variable sets. The configuration reference of the website shows it. */
  description: string;
}

/**
 * The variables that only the environment sets: the bootstrap variables and the
 * other variables outside the configuration file. `loadConfig` does not read them,
 * so `zelkova config` reads them from the environment. The configuration reference
 * of the website shows this list.
 */
export const ENVIRONMENT_VARIABLES: readonly EnvironmentVariable[] = [
  { variable: 'ZELKOVA_CONFIG', description: 'The path of the configuration file. The default is `zelkova.config.ts` in the project root.' },
  {
    variable: 'ZELKOVA_APP_VERSION',
    description: 'The version of the application. The default is the version in the `package.json` of the project, else `0.0.0`.',
  },
  {
    variable: 'ZELKOVA_INSTANCE_ID',
    description:
      'The ID of the instance: 1 to 128 letters, digits, `.`, `_` and `-`. The default is the host name and 8 hex characters from the project root.',
  },
  {
    variable: 'ZELKOVA_DEV',
    description:
      '`zelkova dev` sets it to `1`. Then the application allows each registered model that has no allowed setting yet. It has no effect when `NODE_ENV` is `production`. Do not set it in a deployment.',
  },
  {
    variable: 'ZELKOVA_DATABASE_URL',
    secret: 'url',
    description:
      'The URL of the PostgreSQL database, in the form `postgres://<user>:<password>@<host>:<port>/<database>`. Use a direct connection, not a transaction-mode pooler.',
  },
  {
    variable: 'ZELKOVA_MASTER_KEY_PROVIDER',
    description:
      'The provider of the master key: `env` or `gcp-kms`. The default is `env`. The `env` provider does not start when `NODE_ENV` is `production`. The `gcp-kms` provider needs the package `@zelkovajs/key-gcp-kms` in the project.',
  },
  { variable: 'ZELKOVA_MASTER_KEY', secret: 'always', description: 'The master key for the `env` provider: 32 bytes in Base64.' },
  {
    variable: 'ZELKOVA_MASTER_KEY_REF',
    description: 'The master key for the `gcp-kms` provider: the resource name of the CryptoKey, without a key version.',
  },
  {
    variable: 'ZELKOVA_SECRET_STORE',
    description:
      'The secret store that holds the value of each secret: `database`, `env` or `1password`. The default is `database`, and `env` for `zelkova dev`. The `database` store keeps each value in the database, encrypted with the data keys. The `env` store reads the variables `ZELKOVA_SECRET__*`, and it does not start when `NODE_ENV` is `production`. The `1password` store needs the package `@zelkovajs/secrets-op` in the project.',
  },
  {
    variable: 'OP_SERVICE_ACCOUNT_TOKEN',
    secret: 'always',
    description: 'The token of the 1Password service account, for the `1password` secret store.',
  },
  {
    variable: 'ZELKOVA_BROWSER_WORKER_SECRET',
    secret: 'always',
    description:
      'The secret of the browser worker: 32 random bytes as hex. The instance and the worker container need the same value. `browser.workerUrl` needs it. `zelkova dev` makes one for its local worker.',
  },
  // The OTLP exporter reads the collector headers, such as an auth token, from these variables.
  {
    variable: 'OTEL_EXPORTER_OTLP_HEADERS',
    secret: 'always',
    description: 'The headers that the metric exporter sends to the collector, such as an auth token, in the form `key=value,key=value`.',
  },
  {
    variable: 'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
    secret: 'always',
    description: 'The headers that the exporter sends only with the metrics, in the same form.',
  },
];

/**
 * The lines of `zelkova config`: each value of the configuration in effect and its
 * source, and then each variable that only the environment sets. The function reads
 * the sections from the configuration, so a new section needs no change here.
 *
 * The rule for a secret: configuration never holds a secret value, because
 * `loadConfig` refuses one. A key such as `clientSecret` holds a secret name, and
 * the function prints the name. The function hides the master key, the collector
 * headers, and the password of each URL, in the configuration and in the environment.
 */
export function describeConfig(config: Configuration, env: Environment): string[] {
  const rows: Array<[string, string, string]> = [];
  for (const path of leafPaths(config.values as unknown as Record<string, unknown>).sort()) {
    rows.push([path, formatValue(config.get(path)), sourceText(config.source(path))]);
  }
  const lines = [`Configuration file: ${config.file ?? 'none. The defaults and the environment give each value.'}`, ''];
  lines.push(...table(['Setting', 'Value', 'Source'], rows));

  const envRows: Array<[string, string, string]> = [];
  for (const { variable, secret } of ENVIRONMENT_VARIABLES) {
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

/** The rows in columns, with two spaces between the columns. */
function table(header: [string, string, string], rows: ReadonlyArray<[string, string, string]>): string[] {
  const all = [header, ...rows];
  const width = (column: number): number => Math.max(...all.map((row) => row[column]!.length));
  const first = width(0);
  const second = width(1);
  return all.map(([a, b, c]) => (c === '' ? `${a.padEnd(first)}  ${b}` : `${a.padEnd(first)}  ${b.padEnd(second)}  ${c}`).trimEnd());
}
