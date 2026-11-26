import { Kysely, sql } from 'kysely';

import type { Clock } from '@zelkovajs/contracts';
import { accessContribution } from '@zelkovajs/access';
import type { ConnectionBinding } from '@zelkovajs/access';
import { identityContribution } from '@zelkovajs/identity';
import { llmContribution } from '@zelkovajs/llm';
import type { ConfiguredModel } from '@zelkovajs/llm';
import { createLogger, loggerContribution } from '@zelkovajs/logger';
import { dbosRuntimeContribution, runtimeContribution } from '@zelkovajs/runtime';
import {
  findPendingMigrations,
  migrate,
  pgConnection,
  readStoreEnvironment,
  resolveStoreSettings,
} from '@zelkovajs/store';
import type {
  ApplyResult,
  Crypto,
  Database,
  MasterKeyProvider,
  StoreConnection,
  StoreContribution,
  StoreOptions,
} from '@zelkovajs/store';

import type { Configuration, Environment } from './config.js';
import { StartupError } from './errors.js';
import type { OutputLine } from './output.js';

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
 * from the environment. The function connects to nothing. If the override gives both
 * the connection and the master key provider, it reads no variable.
 * @throws {StartupError} at step 1 if a variable is missing or not valid.
 */
export function storeAccess(config: Configuration, env: Environment, override: StoreAccessOverride = {}): StoreAccess {
  if (override.connection !== undefined && override.masterKeyProvider !== undefined) {
    return { connection: override.connection, masterKeyProvider: override.masterKeyProvider, databaseUrl: null };
  }
  let read;
  try {
    read = readStoreEnvironment(env);
  } catch (error) {
    throw new StartupError(1, [(error as Error).message], { cause: error });
  }
  const settings = resolveStoreSettings(config.values.store);
  return {
    connection:
      override.connection ??
      pgConnection({ url: read.databaseUrl, poolMax: settings.poolMax, statementTimeoutMs: settings.statementTimeoutMs }),
    masterKeyProvider: override.masterKeyProvider ?? read.masterKeyProvider,
    databaseUrl: read.databaseUrl,
  };
}

export interface ContributionOptions {
  /** `ZELKOVA_DATABASE_URL`. With it, the runtime contribution has the DBOS upgrade hook. */
  databaseUrl: string | null;
  /** The adapter bindings, for the secret references of access management. */
  bindings?: readonly ConnectionBinding[];
  /** The models, for the secret references of the LLM provider. */
  models?: Readonly<Record<string, ConfiguredModel>>;
}

/**
 * The store contribution of each module, in the order of SPECS.md, section
 * "Application, configuration, and command line", part "3. Data": system store,
 * logger, identity, runtime and LLM provider. The store adds its own contribution
 * first. Access management has no migrations, and it goes after identity. The chat
 * session manager and the scheduler arrive in milestone 4.
 */
export function moduleContributions(options: ContributionOptions): StoreContribution[] {
  return [
    loggerContribution,
    identityContribution,
    accessContribution(options.bindings ?? []),
    options.databaseUrl === null ? runtimeContribution : dbosRuntimeContribution({ databaseUrl: options.databaseUrl }),
    llmContribution(options.models ?? {}),
  ];
}

// The upgrade hooks of milestone 1 write admin entries with no data. So the logger of
// `zelkova migrate` needs no encryption, and the store keeps the data keys closed.
const noCrypto: Crypto = {
  encrypt: () => Promise.reject(new Error('The logger of zelkova migrate has no encryption.')),
  decrypt: () => Promise.reject(new Error('The logger of zelkova migrate has no encryption.')),
};

export interface MigrateApplicationOptions {
  config: Configuration;
  access: StoreAccess;
  contributions: readonly StoreContribution[];
  env?: Environment;
  clock?: Clock;
  out?: OutputLine;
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
    return await migrate({ ...storeOptions, logger });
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
  const db = new Kysely<Database>({ dialect: options.access.connection.createDialect() });
  try {
    const { rows } = await sql<{ exists: boolean }>`select to_regclass('schema_migrations') is not null as exists`.execute(db);
    const applied =
      rows[0]?.exists === true
        ? await db.selectFrom('schema_migrations').select(['id', 'module', 'applied_at']).orderBy('id').execute()
        : [];
    return {
      applied: applied.map((row) => ({ id: row.id, module: row.module, appliedAt: new Date(row.applied_at).toISOString() })),
      pending: await findPendingMigrations(db, options.contributions),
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
