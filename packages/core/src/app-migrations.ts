import { Kysely, sql } from 'kysely';

import { adapterMetaOf } from '@zelkovajs/adapter-kit/contracts';
import type { ConfiguredAdapter } from '@zelkovajs/adapter-kit/contracts';

import { ZelkovaError, systemClock } from './contracts/index.js';
import type { Clock } from './contracts/index.js';
import { readMigrationStatus } from './bootstrap.js';
import type { MigrationStatus } from './bootstrap.js';
import type { Configuration, Environment } from './config.js';
import { StartupError } from './errors.js';
import type { ZelkovaModuleOptions } from './module.js';
import { resolveSettingRefs } from './setting.js';
import { APP_MODULE, applyMigrations, pgConnection, resolveStoreSettings } from './store/index.js';
import { planMigrations } from './store/migrations.js';
import type { ApplyResult, Database, SqlMigration, StoreConnection, StoreContribution } from './store/index.js';

// The application migrations of issue #800. The application module holds the migrations
// for the system store. The configuration of a PostgreSQL adapter holds the migrations
// for the database of that adapter. `zelkova migrate` applies both.

/** The kind of adapter whose database takes application migrations. */
const POSTGRES_KIND = 'postgres';

/** The application migrations for the database of one PostgreSQL adapter. */
export interface AdapterMigrations {
  /** The name of the adapter in the application module. */
  adapter: string;
  /** The `user` of the adapter: the role of the running instance. */
  user: string;
  migrations: SqlMigration[];
}

/** Each set of application migrations, by target database. */
export interface AppMigrations {
  /** The migrations for the system store, from the application module. */
  store: SqlMigration[];
  /** The migrations for the database of each PostgreSQL adapter, in the order of the adapter names. */
  adapters: AdapterMigrations[];
}

/** The store contribution of the application migrations for the system store. It is empty without migrations. */
export function appContributions(migrations: readonly SqlMigration[]): StoreContribution[] {
  return migrations.length === 0 ? [] : [{ module: APP_MODULE, migrations: [...migrations] }];
}

/**
 * The variable that holds the migration URL of an adapter, for example
 * `ZELKOVA_MIGRATE_URL__CRM_DB` for the adapter `crm-db`. Only `zelkova migrate` and `zelkova dev` read it.
 */
export function migrateUrlVariable(adapter: string): string {
  return `ZELKOVA_MIGRATE_URL__${adapter.toUpperCase().replace(/-/g, '_')}`;
}

/**
 * Reads and checks the application migrations of the module. A `setting('app.*')` in
 * the configuration of an adapter gets its value from `config`.
 * @throws {StartupError} with the exit code 2 for a problem of a migration.
 */
export function readApplicationMigrations(options: ZelkovaModuleOptions, config: Configuration): AppMigrations {
  const problems: string[] = [];
  const adapters: Record<string, ConfiguredAdapter> = {};
  for (const [name, configured] of Object.entries(options.adapters ?? {})) {
    if (configured === undefined) continue;
    adapters[name] = { ...configured, config: resolveSettingRefs(configured.config, (path) => config.get(path), `The adapter "${name}"`, problems) };
  }
  if (problems.length > 0) throw new StartupError(2, problems);
  return appMigrationsOf(options.migrations ?? [], adapters);
}

/**
 * Collects the application migrations from the module and from the configuration of
 * each PostgreSQL adapter, whose setting references have their values. Each ID must be
 * unique over all targets, so `zelkova migrate --baseline <id>` finds one target.
 * @throws {StartupError} with the exit code 2 for a problem of a migration.
 */
export function appMigrationsOf(store: readonly SqlMigration[], adapters: Readonly<Record<string, ConfiguredAdapter>>): AppMigrations {
  const problems: string[] = [];
  const result: AppMigrations = { store: [...store], adapters: [] };
  const sets: { label: string; migrations: readonly SqlMigration[] }[] = [{ label: 'The application module', migrations: store }];
  for (const name of Object.keys(adapters).sort()) {
    const configured = adapters[name]!;
    if (adapterMetaOf(configured.adapter)?.system !== POSTGRES_KIND) continue;
    const config = configured.config as { migrations?: unknown; user?: unknown } | null | undefined;
    const migrations = config?.migrations;
    if (migrations === undefined) continue;
    if (!Array.isArray(migrations)) {
      problems.push(`The adapter "${name}" has "migrations" that is not a list.`);
      continue;
    }
    if (migrations.length === 0) continue;
    if (typeof config?.user !== 'string' || config.user === '') {
      problems.push(`The adapter "${name}" has migrations, but no "user".`);
      continue;
    }
    result.adapters.push({ adapter: name, user: config.user, migrations: migrations as SqlMigration[] });
    sets.push({ label: `The adapter "${name}"`, migrations: migrations as SqlMigration[] });
  }

  const owners = new Map<string, string>();
  for (const { label, migrations } of sets) {
    try {
      planMigrations([{ module: APP_MODULE, migrations: [...migrations] }], { withStore: false });
    } catch (error) {
      problems.push(`${label}: ${(error as Error).message}`);
      continue;
    }
    for (const { id } of migrations) {
      const owner = owners.get(id);
      if (owner !== undefined) problems.push(`${owner} and ${label.charAt(0).toLowerCase()}${label.slice(1)} both have the migration "${id}".`);
      owners.set(id, label);
    }
  }
  const variables = new Map<string, string>();
  for (const { adapter } of result.adapters) {
    const variable = migrateUrlVariable(adapter);
    const other = variables.get(variable);
    if (other !== undefined) problems.push(`The adapters "${other}" and "${adapter}" have migrations and the same variable ${variable}.`);
    variables.set(variable, adapter);
  }
  if (problems.length > 0) throw new StartupError(2, problems);
  return result;
}

/**
 * The connection for the migrations of an adapter, from its variable. The running
 * instance never reads the variable.
 * @throws {StartupError} with the exit code 2 if the variable is missing or is not a PostgreSQL URL.
 *   The message never holds the value.
 */
export function adapterMigrateConnection(adapter: string, env: Environment, config: Configuration): StoreConnection {
  const variable = migrateUrlVariable(adapter);
  const url = env[variable];
  if (url === undefined || url === '') {
    throw new StartupError(1, [
      `The adapter "${adapter}" has migrations. Set ${variable} to the URL of a role that can change the tables of its database.`,
    ]);
  }
  if (!URL.canParse(url) || !['postgres:', 'postgresql:'].includes(new URL(url).protocol)) {
    throw new StartupError(1, [`${variable} is not a PostgreSQL URL. Use the form postgres://<user>:<password>@<host>:<port>/<database>.`]);
  }
  return pgConnection({ url, poolMax: 1, statementTimeoutMs: resolveStoreSettings(config.values.store).statementTimeoutMs });
}

export interface MigrateAdapterOptions {
  target: AdapterMigrations;
  /** The connection with the migration credential of the adapter. */
  connection: StoreConnection;
  clock?: Clock;
  /** Records the migrations up to this ID as applied, and runs none. */
  baseline?: string;
  /** Runs once if a different `zelkova migrate` holds the lock, before the command waits for it. */
  onLockWait?: () => void;
}

/**
 * Applies the pending migrations of an adapter target, with the same lock, checksums and
 * transactions as the migrations of Zelkova. Then it lets the role of the adapter read
 * `schema_migrations`, because the adapter compares the table with its migrations when it opens.
 */
export async function migrateAdapterDatabase(options: MigrateAdapterOptions): Promise<ApplyResult> {
  const { target } = options;
  const db = new Kysely<Database>({ dialect: options.connection.createDialect() });
  try {
    const result = await applyMigrations(
      db,
      [{ module: APP_MODULE, migrations: target.migrations }],
      options.clock ?? systemClock,
      async () => {},
      options.onLockWait,
      { withStore: false, ...(options.baseline !== undefined ? { baseline: options.baseline } : {}) },
    );
    await sql`grant select on schema_migrations to ${sql.id(target.user)}`.execute(db);
    return result;
  } catch (error) {
    throw adapterError(target.adapter, error);
  } finally {
    await db.destroy();
  }
}

/** The applied and the pending migrations of an adapter target. It changes nothing. */
export async function adapterMigrationStatus(target: AdapterMigrations, connection: StoreConnection): Promise<MigrationStatus> {
  try {
    return await readMigrationStatus(connection, [{ module: APP_MODULE, migrations: target.migrations }], { withStore: false });
  } catch (error) {
    throw adapterError(target.adapter, error);
  }
}

/** The connection error of the store names the system store, so the error of an adapter target names the adapter. */
function adapterError(adapter: string, error: unknown): unknown {
  if (error instanceof ZelkovaError && error.details?.source === 'system-store') {
    return new ZelkovaError('source_unavailable', `The database of the adapter "${adapter}" is not reachable.`, { source: adapter }, {
      cause: error,
    });
  }
  return error;
}
