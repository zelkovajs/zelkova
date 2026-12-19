import { Kysely, sql } from 'kysely';

import type { Clock, OutputLine } from './contracts/index.js';
import { accessContribution } from './access/index.js';
import { browserContribution } from './browser/index.js';
import { chatContributionFor } from './chat/index.js';
import type { ConnectionBinding } from './access/index.js';
import { identityContributionFor } from './identity/index.js';
import { llmContribution } from './llm/index.js';
import type { ConfiguredModel } from '@zelkovajs/adapter-kit/contracts';
import { createLogger, loggerContribution } from './logger/index.js';
import { RUNS_RETENTION, dbosRuntimeContribution, runtimeContribution, withUpgradeCancel } from './runtime/index.js';
import type { RuntimeUpgrade } from './runtime/index.js';
import { schedulerContribution } from './scheduler/index.js';
import {
  exportStoredSecrets,
  findPendingMigrations,
  migrate,
  purgeStoredSecrets,
  pgConnection,
  readDatabaseUrl,
  readStoreEnvironment,
  resolveStoreSettings,
  rewrapMasterKey,
} from './store/index.js';
import type {
  ApplyResult,
  Crypto,
  Database,
  MasterKeyProvider,
  PlanOptions,
  RetentionTarget,
  RewrapResult,
  StoreConnection,
  StoreContribution,
  StoreOptions,
} from './store/index.js';

import type { Configuration, Environment } from './config.js';
import { StartupError } from './errors.js';

/** How the instance reaches the system store. A test gives an embedded PostgreSQL. */
export interface StoreAccess {
  connection: StoreConnection;
  masterKeyProvider: MasterKeyProvider;
  /** `ZELKOVA_DATABASE_URL`, or `null` when a test gives the connection. DBOS needs it. */
  databaseUrl: string | null;
}

export interface StoreAccessOverride {
  connection?: StoreConnection;
  masterKeyProvider?: MasterKeyProvider;
}

/**
 * Reads the bootstrap variables `ZELKOVA_DATABASE_URL` and the master key settings
 * from the environment. For a key provider other than `env`, it imports the package of
 * the provider from the project in `cwd`. The function connects to nothing. If the
 * override gives both the connection and the master key provider, it reads no variable.
 * @throws {StartupError} at step 1 if a variable is missing or not valid, or if the
 *   project lacks the package of the key provider.
 */
export async function storeAccess(
  config: Configuration,
  env: Environment,
  override: StoreAccessOverride = {},
  cwd: string = process.cwd(),
): Promise<StoreAccess> {
  if (override.connection !== undefined && override.masterKeyProvider !== undefined) {
    return { connection: override.connection, masterKeyProvider: override.masterKeyProvider, databaseUrl: null };
  }
  let read;
  try {
    // With a master key provider in the override, the core loads no key provider package.
    read =
      override.masterKeyProvider !== undefined
        ? { databaseUrl: readDatabaseUrl(env), masterKeyProvider: override.masterKeyProvider }
        : await readStoreEnvironment(env, cwd);
  } catch (error) {
    throw new StartupError(1, [(error as Error).message], { cause: error });
  }
  const settings = resolveStoreSettings(config.values.store);
  return {
    connection:
      override.connection ??
      pgConnection({ url: read.databaseUrl, poolMax: settings.poolMax, statementTimeoutMs: settings.statementTimeoutMs }),
    masterKeyProvider: read.masterKeyProvider,
    databaseUrl: read.databaseUrl,
  };
}

export interface ContributionOptions {
  /**
   * `ZELKOVA_DATABASE_URL`. With it and the DBOS executor, the runtime contribution has
   * the DBOS upgrade hook and the DBOS hook of the `runs` target.
   */
  databaseUrl: string | null;
  /**
   * The executor that the application gives in place of the DBOS executor. Then DBOS
   * does not start, so the runtime contribution has no DBOS hook. The default is the
   * DBOS executor.
   */
  customExecutor?: CustomExecutorRetention;
  /** The adapter bindings, for the secret references of access management. */
  bindings?: readonly ConnectionBinding[];
  /** The models, for the secret references of the LLM provider. */
  models?: Readonly<Record<string, ConfiguredModel>>;
  /** `identity.linkProviders`, for the secret references of identity. */
  linkProviders?: readonly { provider: string; clientSecret: string }[];
  /** `chat.adapters`, for the secret references of the chat session manager. */
  chatAdapters?: readonly { registration: string; secrets?: Readonly<Record<string, string>> }[];
  /**
   * The workflows of the new code, for `zelkova migrate`. With it, the upgrade hook of
   * the runtime cancels each unfinished run of a workflow version that the new code does
   * not have. `readRuntimeUpgrade` returns it.
   */
  upgrade?: RuntimeUpgrade;
  /** Receives each line of the upgrade hook for standard output. The default writes to standard output. */
  out?: OutputLine;
}

/** What a custom executor adds to the retention of runs. */
export interface CustomExecutorRetention {
  /**
   * The hook that deletes the saved state of the executor for each run, before the
   * retention job deletes the run. An executor with no saved state of its own gives none.
   */
  beforeDeleteRuns?: NonNullable<RetentionTarget['beforeDelete']>;
}

/**
 * The store contribution of each module, in the order of SPECS.md, section
 * "Application, configuration, and command line", part "3. Data": system store,
 * logger, identity, runtime, LLM provider, chat session manager, scheduler and, from
 * milestone 7, the browser module. The store adds its own contribution first. Access
 * management has no migrations, and it goes after identity.
 */
export function moduleContributions(options: ContributionOptions): StoreContribution[] {
  return [
    loggerContribution,
    identityContributionFor(options.linkProviders ?? []),
    accessContribution(options.bindings ?? []),
    runtimeContributionOf(options),
    llmContribution(options.models ?? {}),
    chatContributionFor(options.chatAdapters ?? []),
    schedulerContribution,
    browserContribution,
  ];
}

/**
 * The runtime contribution for the executor that the instance uses. Only the DBOS
 * executor starts DBOS, so only the DBOS executor gets the DBOS hooks.
 */
function runtimeContributionOf(options: ContributionOptions): StoreContribution {
  const custom = options.customExecutor;
  const out = options.out !== undefined ? { out: options.out } : {};
  if (custom === undefined && options.databaseUrl !== null) {
    return dbosRuntimeContribution({
      databaseUrl: options.databaseUrl,
      ...(options.upgrade !== undefined ? { upgrade: options.upgrade } : {}),
      ...out,
    });
  }
  const contribution =
    custom?.beforeDeleteRuns === undefined
      ? runtimeContribution
      : { ...runtimeContribution, retention: [{ ...RUNS_RETENTION, beforeDelete: custom.beforeDeleteRuns }] };
  // No engine runs at migrate, so each cancelled run stops at its next status check.
  return options.upgrade === undefined ? contribution : withUpgradeCancel(contribution, { ...options.upgrade, ...out });
}

// The upgrade hooks of milestone 1 and `zelkova keys rewrap` write admin entries with
// no data. So the logger of these commands needs no encryption, and the store keeps the
// data keys closed. `zelkova keys reset` uses it too.
export const noCrypto: Crypto = {
  encrypt: () => Promise.reject(new Error('The logger of this command has no encryption.')),
  decrypt: () => Promise.reject(new Error('The logger of this command has no encryption.')),
};

export interface MigrateApplicationOptions {
  config: Configuration;
  access: StoreAccess;
  contributions: readonly StoreContribution[];
  env?: Environment;
  clock?: Clock;
  out?: OutputLine;
  /** Runs once if a different `zelkova migrate` holds the lock, before the command waits for it. */
  onLockWait?: () => void;
  /** Records the application migrations up to this ID as applied, and runs none. */
  baseline?: string;
}

/**
 * The logic of `zelkova migrate`. It applies the migrations in the order of their IDs,
 * and then it runs the upgrade hooks in the order of the contributions.
 */
export async function migrateApplication(options: MigrateApplicationOptions): Promise<ApplyResult> {
  const storeOptions = migrateStoreOptions(options);
  const db = new Kysely<Database>({ dialect: options.access.connection.createDialect() });
  const logger = createLogger({ store: { db, crypto: noCrypto }, ...(options.out !== undefined ? { out: options.out } : {}) });
  try {
    return await migrate({
      ...storeOptions,
      logger,
      ...(options.onLockWait !== undefined ? { onLockWait: options.onLockWait } : {}),
      ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
    });
  } finally {
    await logger.close();
    await db.destroy();
  }
}

export interface RewrapApplicationOptions {
  /** The connection, and the master key that wraps the data keys now. */
  access: StoreAccess;
  /** The master key that wraps the data keys after the command. */
  newMasterKeyProvider: MasterKeyProvider;
  env?: Environment;
  clock?: Clock;
  out?: OutputLine;
}

/**
 * The logic of `zelkova keys rewrap`. It starts a logger as `zelkova migrate` does, and
 * the store writes the `keys.rewrap` admin entry in the rewrap transaction.
 * @throws {ZelkovaError} if a step fails. Then each data key stays as it was, and no
 *   admin entry exists.
 */
export async function rewrapApplication(options: RewrapApplicationOptions): Promise<RewrapResult> {
  const db = new Kysely<Database>({ dialect: options.access.connection.createDialect() });
  const logger = createLogger({
    store: { db, crypto: noCrypto },
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.out !== undefined ? { out: options.out } : {}),
  });
  try {
    return await rewrapMasterKey({
      connection: options.access.connection,
      oldMasterKeyProvider: options.access.masterKeyProvider,
      newMasterKeyProvider: options.newMasterKeyProvider,
      logger,
      contributions: [loggerContribution],
      nodeEnv: (options.env ?? process.env)['NODE_ENV'],
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
  } finally {
    await logger.close();
    await db.destroy();
  }
}

export interface LegacySecretsApplicationOptions {
  config: Configuration;
  access: StoreAccess;
  env?: Environment;
  clock?: Clock;
  out?: OutputLine;
}

/**
 * The logic of `zelkova secrets export`, for a move to a different store. It writes the
 * user credentials of the table `secrets` to a new file with the mode `0600`, and one
 * `secrets.export` admin entry. It skips each value of a lost data key. The entry and
 * the standard output hold no value.
 * @returns the names of the exported secrets, and the names of the skipped lost values.
 */
export async function exportSecretsApplication(
  options: LegacySecretsApplicationOptions & { file: string },
): Promise<{ names: string[]; skipped: string[] }> {
  const db = new Kysely<Database>({ dialect: options.access.connection.createDialect() });
  const logger = createLogger({ store: { db, crypto: noCrypto }, ...(options.out !== undefined ? { out: options.out } : {}) });
  try {
    return await exportStoredSecrets({
      connection: options.access.connection,
      masterKeyProvider: options.access.masterKeyProvider,
      settings: options.config.values.store,
      nodeEnv: (options.env ?? process.env)['NODE_ENV'],
      logger,
      file: options.file,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.out !== undefined ? { out: options.out } : {}),
    });
  } finally {
    await logger.close();
    await db.destroy();
  }
}

/**
 * The logic of `zelkova secrets purge`, after a move to a different store. It deletes the
 * user credentials from the table `secrets`, and writes one `secrets.purge` admin entry.
 * @returns the names of the deleted secrets.
 */
export async function purgeSecretsApplication(options: LegacySecretsApplicationOptions & { force?: boolean }): Promise<string[]> {
  const db = new Kysely<Database>({ dialect: options.access.connection.createDialect() });
  const logger = createLogger({ store: { db, crypto: noCrypto }, ...(options.out !== undefined ? { out: options.out } : {}) });
  try {
    return await purgeStoredSecrets({
      connection: options.access.connection,
      logger,
      ...(options.force !== undefined ? { force: options.force } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
  } finally {
    await logger.close();
    await db.destroy();
  }
}

export interface MigrationStatus {
  applied: { id: string; module: string; appliedAt: string }[];
  pending: string[];
}

/** The logic of `zelkova migrate --status`. It lists the migrations and changes nothing. */
export async function migrationStatus(options: Omit<MigrateApplicationOptions, 'out' | 'clock' | 'env'>): Promise<MigrationStatus> {
  return readMigrationStatus(options.access.connection, options.contributions);
}

/** Reads the applied and the pending migrations of one database. It changes nothing. */
export async function readMigrationStatus(
  connection: StoreConnection,
  contributions: readonly StoreContribution[],
  options: PlanOptions = {},
): Promise<MigrationStatus> {
  const db = new Kysely<Database>({ dialect: connection.createDialect() });
  try {
    const { rows } = await sql<{ exists: boolean }>`select to_regclass('schema_migrations') is not null as exists`.execute(db);
    const applied =
      rows[0]?.exists === true
        ? await db.selectFrom('schema_migrations').select(['id', 'module', 'applied_at']).orderBy('id').execute()
        : [];
    return {
      applied: applied.map((row) => ({ id: row.id, module: row.module, appliedAt: new Date(row.applied_at).toISOString() })),
      pending: await findPendingMigrations(db, contributions, options),
    };
  } finally {
    await db.destroy();
  }
}

function migrateStoreOptions(options: MigrateApplicationOptions): StoreOptions {
  return {
    connection: options.access.connection,
    masterKeyProvider: options.access.masterKeyProvider,
    contributions: options.contributions,
    settings: options.config.values.store,
    nodeEnv: (options.env ?? process.env)['NODE_ENV'],
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.out !== undefined ? { out: options.out } : {}),
  };
}
