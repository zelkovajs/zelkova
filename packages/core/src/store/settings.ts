import { ZelkovaError, parseDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

import { loadKeyProvider } from './key-provider.js';
import { readSecretStore } from './secret-store.js';
import { envMasterKeyProvider } from './master-key.js';
import type { MasterKeyProvider } from './types.js';

/** The `store` section of `zelkova.config.ts`. */
export interface StoreSettingsInput {
  pool?: { max?: number };
  statementTimeout?: Duration;
  /** The time between two checks of the revision of the secret store. At least `5m`. */
  secretCheckInterval?: Duration;
  /** The age of the active data key that makes an instance rotate it. */
  dataKeyRotation?: Duration;
  /** The settings of the retention job. */
  retention?: { interval?: Duration; batchSize?: number; maxRuntime?: Duration };
}

/** The `store` settings after `resolveStoreSettings` parsed them. */
export interface StoreSettings {
  poolMax: number;
  statementTimeoutMs: number;
  /** The time between two checks of the revision of the secret store. */
  secretCheckIntervalMs: number;
  /** The age of the active data key that makes an instance rotate it. */
  dataKeyRotationMs: number;
  /** The time between two runs of the retention job. */
  retentionIntervalMs: number;
  /** The number of rows that the retention job deletes in one batch. */
  retentionBatchSize: number;
  /** The limit of one run of the retention job. */
  retentionMaxRuntimeMs: number;
}

export const STORE_SETTING_DEFAULTS = {
  pool: { max: 20 },
  statementTimeout: '30s',
  secretCheckInterval: '15m',
  dataKeyRotation: '30d',
  retention: { interval: '10m', batchSize: 1000, maxRuntime: '5m' },
} as const satisfies StoreSettingsInput;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid.
 */
export function resolveStoreSettings(input: StoreSettingsInput = {}): StoreSettings {
  const poolMax = input.pool?.max ?? STORE_SETTING_DEFAULTS.pool.max;
  // `zelkova migrate` holds one connection for the lock while the upgrade hooks use a second one.
  if (!Number.isInteger(poolMax) || poolMax < 2) {
    throw new ZelkovaError('invalid_input', 'The setting store.pool.max must be a whole number of 2 or more.', {
      setting: 'store.pool.max',
    });
  }
  const defaults = STORE_SETTING_DEFAULTS.retention;
  const retention = {
    interval: input.retention?.interval ?? defaults.interval,
    batchSize: input.retention?.batchSize ?? defaults.batchSize,
    maxRuntime: input.retention?.maxRuntime ?? defaults.maxRuntime,
  };
  if (!Number.isInteger(retention.batchSize) || retention.batchSize < 1) {
    throw new ZelkovaError('invalid_input', 'The setting store.retention.batchSize must be a whole number of 1 or more.', {
      setting: 'store.retention.batchSize',
    });
  }
  return {
    poolMax,
    statementTimeoutMs: parseSetting('store.statementTimeout', input.statementTimeout ?? STORE_SETTING_DEFAULTS.statementTimeout),
    secretCheckIntervalMs: parseCheckInterval(input.secretCheckInterval ?? STORE_SETTING_DEFAULTS.secretCheckInterval),
    dataKeyRotationMs: parsePositiveSetting('store.dataKeyRotation', input.dataKeyRotation ?? STORE_SETTING_DEFAULTS.dataKeyRotation),
    retentionIntervalMs: parsePositiveSetting('store.retention.interval', retention.interval),
    retentionBatchSize: retention.batchSize,
    retentionMaxRuntimeMs: parsePositiveSetting('store.retention.maxRuntime', retention.maxRuntime),
  };
}

/** The shortest `store.secretCheckInterval`. Each check of each instance counts against the rate limits of the secret store. */
const MIN_SECRET_CHECK_INTERVAL_MS = 5 * 60_000;

function parseCheckInterval(value: string): number {
  const ms = parseSetting('store.secretCheckInterval', value);
  if (ms < MIN_SECRET_CHECK_INTERVAL_MS) {
    throw new ZelkovaError('invalid_input', 'The setting store.secretCheckInterval must be 5m or longer.', {
      setting: 'store.secretCheckInterval',
    });
  }
  return ms;
}

/** Parses a duration that must be longer than zero. A zero interval makes a job run without a pause. */
function parsePositiveSetting(setting: string, value: string): number {
  const ms = parseSetting(setting, value);
  if (ms <= 0) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be longer than zero.`, { setting });
  }
  return ms;
}

function parseSetting(setting: string, value: string): number {
  try {
    return parseDuration(value);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} is not valid: ${(error as Error).message}`, { setting });
  }
}

/** The bootstrap settings that the store reads from the environment. */
export interface StoreEnvironment {
  databaseUrl: string;
  masterKeyProvider: MasterKeyProvider;
}

/**
 * Refuses the `env` master key provider when `NODE_ENV` is `production`. `setting`
 * names the variable of the provider in the message.
 * @throws {ZelkovaError} with the code `invalid_input`. The message names the setting.
 */
export function assertMasterKeyProviderAllowed(
  providerId: string,
  nodeEnv: string | undefined,
  setting = 'ZELKOVA_MASTER_KEY_PROVIDER',
): void {
  if (providerId === 'env' && nodeEnv === 'production') {
    throw new ZelkovaError(
      'invalid_input',
      `${setting} is "env", and NODE_ENV is "production". ` +
        'The env provider keeps the master key beside the database. Use a key service in production.',
      { setting },
    );
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Reads `ZELKOVA_DATABASE_URL` and the master key settings from the environment. For
 * a provider other than `env`, it imports the package of the provider from the project
 * in `cwd`. The function connects to nothing.
 * @throws {ZelkovaError} with the code `invalid_input`. The message names the setting.
 */
export async function readStoreEnvironment(env: Env = process.env, cwd = process.cwd()): Promise<StoreEnvironment> {
  const databaseUrl = readDatabaseUrl(env);
  return { databaseUrl, masterKeyProvider: await readMasterKeyProvider(env, 'ZELKOVA_MASTER_KEY', cwd) };
}

const BOOTSTRAP_VARIABLES = ['ZELKOVA_DATABASE_URL', 'ZELKOVA_MASTER_KEY_PROVIDER', 'ZELKOVA_MASTER_KEY', 'ZELKOVA_MASTER_KEY_REF', 'ZELKOVA_SECRET_STORE'];

/** True if one bootstrap variable is set. `zelkova check` then reads each bootstrap variable. */
export function readsBootstrapVariables(env: Env = process.env): boolean {
  return BOOTSTRAP_VARIABLES.some((name) => isSet(env, name));
}

/**
 * The checks of `zelkova check` on the bootstrap variables. They use the rules of
 * `readStoreEnvironment`, and they connect to nothing. If no bootstrap variable is set,
 * the checks give no problem. So CI needs no database URL and no master key. If one
 * bootstrap variable is set, the checks read the database URL and the master key
 * settings and the secret store as startup reads them. A missing variable then gives a problem.
 * @returns each problem, or an empty list.
 */
export async function checkStoreEnvironment(env: Env = process.env, cwd = process.cwd()): Promise<string[]> {
  if (!readsBootstrapVariables(env)) return [];
  const problems: string[] = [];
  const attempt = async (read: (env: Env) => unknown): Promise<void> => {
    try {
      await read(env);
    } catch (error) {
      problems.push((error as Error).message);
    }
  };
  await attempt(readDatabaseUrl);
  await attempt((e) => readMasterKeyProvider(e, 'ZELKOVA_MASTER_KEY', cwd));
  await attempt((e) => readSecretStore(e, cwd));
  return problems;
}

function isSet(env: Env, name: string): boolean {
  const value = env[name];
  return value !== undefined && value !== '';
}

/** The form of `ZELKOVA_DATABASE_URL` for a Unix socket. DBOS accepts it, and `pg` uses the socket. */
const SOCKET_URL_FORM = 'postgresql://<user>@localhost/<database>?host=/var/run/postgresql';

/**
 * `ZELKOVA_DATABASE_URL`. It must be a `postgres:` or a `postgresql:` URL. The URL must
 * also hold a user name, a host name and a database name of 1 to 63 characters. These
 * are the rules of `getSystemDatabaseUrl` in `@dbos-inc/dbos-sdk` 5.7.0. The DBOS executor
 * gives this URL to DBOS, and DBOS refuses a URL that breaks them. A Unix socket goes in
 * the `host` parameter: `postgresql://<user>@localhost/<database>?host=/var/run/postgresql`.
 */
export function readDatabaseUrl(env: Env): string {
  const databaseUrl = env['ZELKOVA_DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl === '') {
    throw missing('ZELKOVA_DATABASE_URL');
  }
  // The messages do not hold the value, because the URL can hold a password.
  if (!URL.canParse(databaseUrl) || !['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol)) {
    throw new ZelkovaError(
      'invalid_input',
      'ZELKOVA_DATABASE_URL is not a PostgreSQL URL. Use the form postgres://<user>:<password>@<host>:<port>/<database>.',
      { setting: 'ZELKOVA_DATABASE_URL' },
    );
  }
  const url = new URL(databaseUrl);
  // DBOS reads the database name from the path in the same way.
  const databaseName = url.pathname.slice(1);
  const absent = [
    ...(url.username === '' ? ['user name'] : []),
    ...(url.hostname === '' ? ['host name'] : []),
    ...(databaseName === '' ? ['database name'] : []),
  ];
  if (absent.length > 0) {
    throw new ZelkovaError(
      'invalid_input',
      `ZELKOVA_DATABASE_URL has no ${absent.join(' and no ')}. DBOS needs a user name, a host name and a database name in the URL. ` +
        `Use the form postgres://<user>:<password>@<host>:<port>/<database>. For a Unix socket, use the form ${SOCKET_URL_FORM}.`,
      { setting: 'ZELKOVA_DATABASE_URL' },
    );
  }
  if (databaseName.length > 63) {
    throw new ZelkovaError(
      'invalid_input',
      'The database name in ZELKOVA_DATABASE_URL is longer than 63 characters. DBOS refuses a longer name.',
      { setting: 'ZELKOVA_DATABASE_URL' },
    );
  }
  return databaseUrl;
}

/**
 * Reads the new master key of `zelkova keys rewrap` from `ZELKOVA_NEW_MASTER_KEY_PROVIDER`,
 * `ZELKOVA_NEW_MASTER_KEY` and `ZELKOVA_NEW_MASTER_KEY_REF`. These variables have the
 * rules of the master key settings, and the same loader.
 * @throws {ZelkovaError} with the code `invalid_input`. The message names the setting.
 */
export async function readNewMasterKeyProvider(env: Env = process.env, cwd = process.cwd()): Promise<MasterKeyProvider> {
  return readMasterKeyProvider(env, 'ZELKOVA_NEW_MASTER_KEY', cwd);
}

/**
 * Reads `<prefix>_PROVIDER`. The `env` provider reads `<prefix>`. Each other provider
 * comes from its package in the project in `cwd`, and reads `<prefix>_REF`.
 */
async function readMasterKeyProvider(env: Env, prefix: string, cwd: string): Promise<MasterKeyProvider> {
  const providerSetting = `${prefix}_PROVIDER`;
  const providerId = env[providerSetting] || 'env';
  assertMasterKeyProviderAllowed(providerId, env['NODE_ENV'], providerSetting);
  if (providerId !== 'env') {
    const refSetting = `${prefix}_REF`;
    return loadKeyProvider({ id: providerId, setting: providerSetting, refSetting, keyRef: env[refSetting], cwd });
  }
  const encoded = env[prefix];
  if (encoded === undefined || encoded === '') {
    throw missing(prefix);
  }
  return envMasterKeyProvider(decodeMasterKey(encoded, prefix));
}

/** Decodes a Base64 master key of 32 bytes. */
function decodeMasterKey(encoded: string, setting: string): Buffer {
  const key = Buffer.from(encoded, 'base64');
  const canonical = key.toString('base64');
  if (key.length !== 32 || canonical.replace(/=+$/, '') !== encoded.trim().replace(/=+$/, '')) {
    throw new ZelkovaError('invalid_input', `${setting} must be 32 bytes in Base64.`, { setting });
  }
  return key;
}

function missing(setting: string): ZelkovaError {
  return new ZelkovaError('invalid_input', `The environment variable ${setting} is not set.`, { setting });
}
