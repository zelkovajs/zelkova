import { createHash } from 'node:crypto';

import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';

import { ZelkovaError } from '../contracts/index.js';
import type { Clock } from '../contracts/index.js';

import type { Database } from './database.js';
import { copyInternalSecrets } from './internal-keys.js';
import { referenceStoredSecrets } from './legacy-secrets.js';
import { advisoryLockKey } from './locks.js';
import type { CodeMigration, Migration, SqlMigration, StoreContribution } from './types.js';

/** The module name of the system store in `schema_migrations`. */
export const STORE_MODULE = 'store';

/**
 * The module name of each application migration in `schema_migrations`. An application
 * migration can be in the system store or in the database of a PostgreSQL adapter.
 */
export const APP_MODULE = 'app';

/** The name of the advisory lock that `zelkova migrate` holds. */
export const MIGRATE_LOCK = 'zelkova.migrate';

/** The pause between two tries of the lock `zelkova.migrate`. */
const MIGRATE_LOCK_RETRY_MS = 1_000;

const MIGRATION_ID = /^\d{12}_[a-z][a-z0-9-]*_[a-z0-9_-]+$/;

/** The migrations of the system store itself. */
export const storeMigrations: Migration[] = [
  {
    id: '202611260000_store_init',
    sql: [
      `create table data_keys (
        id                   text primary key,
        wrapped_key          bytea not null,
        master_key_provider  text not null,
        master_key_ref       text not null,
        created_at           timestamptz not null default now(),
        retired_at           timestamptz
      )`,
      'create unique index data_keys_one_active on data_keys ((true)) where retired_at is null',
      // `updated_by` holds an account ID, but it has no foreign key to `accounts`.
      // Identity owns `accounts` and creates it after this table. Identity's upgrade
      // hook also writes a secret before any account exists.
      `create table secrets (
        name        text primary key,
        kind        text not null check (kind in ('connection','model','adapter','internal')),
        value_enc   bytea not null,
        created_at  timestamptz not null default now(),
        updated_at  timestamptz not null default now(),
        updated_by  text not null
      )`,
    ],
  },
  {
    // Milestone 7 (#499): the secret store adapter holds each value, and the store keeps
    // only the reference. The migration only adds tables, so a v0.8.0 instance still
    // reads `secrets` during a rolling restart. `updated_by` has no foreign key to
    // `accounts`, as in `secrets`: a store with no identity module, such as the store of
    // a test, applies this migration too.
    id: '202612100000_store_secret-refs',
    sql: [
      `create table secret_refs (
        name        text primary key,
        kind        text not null check (kind in ('connection','model','adapter')),
        ref         text not null,
        created_at  timestamptz not null default now(),
        updated_at  timestamptz not null default now(),
        updated_by  text not null
      )`,
      `create table internal_keys (
        name        text primary key,
        key_enc     bytea not null,
        created_at  timestamptz not null default now()
      )`,
    ],
  },
  {
    // #655: `zelkova keys reset` marks each data key that nobody can unwrap. Startup skips it.
    id: '202612110000_store_lost-data-keys',
    sql: ['alter table data_keys add column lost_at timestamptz'],
  },
  {
    // #883: a secret has no kind. `secrets.kind` only marks the internal rows, and a new
    // user row in either table has no kind. The migration only drops `not null`, so an
    // instance of the version before still starts during a rolling restart. That instance
    // filters with `kind <> 'internal'`, so it does not see a `secrets` row with no kind.
    // `docs/releasing.md` states the limit. A later release drops `secret_refs.kind` (#886).
    id: '202612210000_store_no-secret-kind',
    sql: ['alter table secret_refs alter column kind drop not null', 'alter table secrets alter column kind drop not null'],
  },
  {
    // #886: no code of v0.13.0 or later reads or writes `secret_refs.kind`, so a v0.13.0
    // instance still runs during a rolling restart. An instance before v0.13.0 reads and
    // writes the column, so its list, put and delete of a secret fail.
    id: '202612220000_store_drop-secret-refs-kind',
    sql: ['alter table secret_refs drop column kind'],
  },
];

/**
 * The contribution of the system store. `migrate` and the startup check add it first.
 * Its upgrade hook runs before each other hook, so the internal keys of v0.8.0 are in
 * `internal_keys` before identity and the runtime look for them. The hook also gives each
 * value of `secrets` the reference of the `database` store (#712).
 */
export const storeContribution: StoreContribution = {
  module: STORE_MODULE,
  migrations: storeMigrations,
  async upgrade(store) {
    await copyInternalSecrets(store);
    await referenceStoredSecrets(store.db);
  },
};

/**
 * The SHA-256 of the migration's source, in hexadecimal. The source is the SQL
 * statements of a SQL migration, or the `version` of a code migration. The function
 * text of `up` is not part of it, because a compiler can change that text.
 */
export function migrationChecksum(migration: Migration): string {
  const source = 'sql' in migration ? { sql: migration.sql } : { version: migration.version };
  return createHash('sha256').update(JSON.stringify(source), 'utf8').digest('hex');
}

/** Runs the statements of a SQL migration, or calls `up` of a code migration. */
async function runMigration(migration: Migration, tx: Transaction<Database>): Promise<void> {
  if ('sql' in migration) {
    for (const statement of migration.sql) await sql.raw(statement).execute(tx);
  } else {
    await migration.up(tx);
  }
}

/** Checks that a migration has a source for its checksum. JavaScript callers skip the types. */
function checkMigrationShape(migration: Migration): void {
  const value = migration as Partial<SqlMigration & CodeMigration>;
  const sqlOk = Array.isArray(value.sql) && value.sql.length > 0 && value.sql.every((s) => typeof s === 'string' && s.trim() !== '');
  const codeOk = typeof value.up === 'function' && typeof value.version === 'string' && value.version.trim() !== '';
  const hasSql = 'sql' in value;
  const hasCode = 'up' in value || 'version' in value;
  if (hasSql === hasCode || !(hasSql ? sqlOk : codeOk)) {
    throw new ZelkovaError(
      'invalid_input',
      `The migration "${migration.id}" must have either a non-empty "sql" list, or both "up" and a non-empty "version".`,
      { migration: migration.id },
    );
  }
}

export interface PlannedMigration {
  module: string;
  migration: Migration;
  checksum: string;
}

/** Puts the store's own contribution first, if the list does not hold it. */
export function withStoreContribution(contributions: readonly StoreContribution[]): StoreContribution[] {
  return contributions.some((c) => c.module === STORE_MODULE) ? [...contributions] : [storeContribution, ...contributions];
}

export interface PlanOptions {
  /**
   * Adds the contribution of the system store. The default is true. The database of an
   * adapter has no store tables, so its migrations use false.
   */
  withStore?: boolean;
}

/**
 * Checks each migration ID of each contribution and the store's own, and sorts all
 * migrations by ID.
 * @throws {ZelkovaError} with the code `invalid_input` for an empty entry, or for a bad or repeated ID.
 */
export function planMigrations(contributions: readonly StoreContribution[], options: PlanOptions = {}): PlannedMigration[] {
  const seen = new Set<string>();
  const planned: PlannedMigration[] = [];
  for (const contribution of options.withStore === false ? contributions : withStoreContribution(contributions)) {
    for (const [index, migration] of contribution.migrations.entries()) {
      // JavaScript callers skip the types, so an entry can be `null` or `undefined`.
      if (typeof migration !== 'object' || migration === null) {
        throw new ZelkovaError(
          'invalid_input',
          `The contribution "${contribution.module}" has an empty migration entry at position ${index}.`,
          { module: contribution.module, index },
        );
      }
      if (!MIGRATION_ID.test(migration.id)) {
        throw new ZelkovaError('invalid_input', `The migration ID "${migration.id}" does not match <yyyymmddhhmm>_<module>_<what>.`, {
          migration: migration.id,
        });
      }
      if (seen.has(migration.id)) {
        throw new ZelkovaError('invalid_input', `Two migrations have the ID "${migration.id}".`, { migration: migration.id });
      }
      seen.add(migration.id);
      checkMigrationShape(migration);
      planned.push({ module: contribution.module, migration, checksum: migrationChecksum(migration) });
    }
  }
  return planned.sort((a, b) => (a.migration.id < b.migration.id ? -1 : a.migration.id > b.migration.id ? 1 : 0));
}

/** Reads `schema_migrations`. Returns an empty map if the table does not exist. */
export async function readAppliedMigrations(db: Kysely<Database>): Promise<Map<string, { checksum: string; appliedAt: Date }>> {
  const { rows } = await sql<{ exists: boolean }>`select to_regclass('schema_migrations') is not null as exists`.execute(db);
  const applied = new Map<string, { checksum: string; appliedAt: Date }>();
  if (rows[0]?.exists !== true) return applied;
  for (const row of await db.selectFrom('schema_migrations').select(['id', 'checksum', 'applied_at']).execute()) {
    applied.set(row.id, { checksum: row.checksum, appliedAt: row.applied_at });
  }
  return applied;
}

/**
 * Returns the IDs of the migrations in the code that the database lacks, in ID order.
 * A migration in the database that the code does not know is allowed.
 */
export async function findPendingMigrations(
  db: Kysely<Database>,
  contributions: readonly StoreContribution[],
  options: PlanOptions = {},
): Promise<string[]> {
  const applied = await readAppliedMigrations(db);
  return planMigrations(contributions, options)
    .filter((p) => !applied.has(p.migration.id))
    .map((p) => p.migration.id);
}

/** The error that stops startup when the database lacks a migration. */
export function pendingMigrationsError(pending: readonly string[]): ZelkovaError {
  return new ZelkovaError(
    'conflict',
    `The database lacks ${pending.length} migration(s): ${pending.join(', ')}. Run zelkova migrate.`,
    { reason: 'pending_migrations', missing: [...pending] },
  );
}

export interface ApplyResult {
  applied: string[];
}

export interface ApplyOptions extends PlanOptions {
  /**
   * With this ID, the function records each pending application migration up to the ID
   * as applied, and it runs no migration. `afterApply` does not run. An application
   * that applied its SQL by hand uses it once, with `zelkova migrate --baseline`.
   */
  baseline?: string;
}

/**
 * The migrations part of `zelkova migrate`. The function holds the advisory lock on one
 * connection, checks the checksums, and applies each pending migration in its own
 * transaction. `afterApply` runs while the function holds the lock: `migrate` runs
 * the upgrade hooks there. `onLockWait` runs once if a different session holds the lock.
 */
export async function applyMigrations(
  db: Kysely<Database>,
  contributions: readonly StoreContribution[],
  clock: Clock,
  afterApply: () => Promise<void>,
  onLockWait: () => void = () => {},
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const planned = planMigrations(contributions, options);
  const lockKey = advisoryLockKey(MIGRATE_LOCK);
  return db.connection().execute(async (conn) => {
    // The function tries the lock between statements, so no transaction stays open while
    // it waits. `CREATE INDEX CONCURRENTLY` of `DBOS.migrate` in the other command waits
    // for each open transaction. Decision 0011, step 5, states that deadlock.
    let waited = false;
    for (;;) {
      const { rows } = await sql<{ locked: boolean }>`select pg_try_advisory_lock(${lockKey}::bigint) as locked`.execute(conn);
      if (rows[0]?.locked === true) break;
      if (!waited) onLockWait();
      waited = true;
      await clock.sleep(MIGRATE_LOCK_RETRY_MS);
    }
    try {
      await sql`create table if not exists schema_migrations (
        id          text primary key,
        module      text not null,
        checksum    text not null,
        applied_at  timestamptz not null default now()
      )`.execute(conn);
      const applied = await readAppliedMigrations(conn);

      const changed = planned
        .filter((p) => applied.has(p.migration.id) && applied.get(p.migration.id)?.checksum !== p.checksum)
        .map((p) => p.migration.id);
      if (changed.length > 0) {
        throw new ZelkovaError(
          'conflict',
          `The source of applied migration(s) changed: ${changed.join(', ')}. ` +
            'Do not edit an applied migration. Write a new migration. No migration was applied.',
          { reason: 'checksum_changed', changed },
        );
      }

      const pending = planned.filter((item) => !applied.has(item.migration.id));
      const baseline = options.baseline;
      if (baseline !== undefined) {
        const marked = pending.filter((p) => p.module === APP_MODULE && p.migration.id <= baseline);
        await conn.transaction().execute(async (tx) => {
          for (const p of marked) {
            await tx
              .insertInto('schema_migrations')
              .values({ id: p.migration.id, module: p.module, checksum: p.checksum, applied_at: clock.now() })
              .execute();
          }
        });
        return { applied: marked.map((p) => p.migration.id) };
      }

      const done: string[] = [];
      for (const p of pending) {
        try {
          await conn.transaction().execute(async (tx) => {
            await runMigration(p.migration, tx);
            await tx
              .insertInto('schema_migrations')
              .values({ id: p.migration.id, module: p.module, checksum: p.checksum, applied_at: clock.now() })
              .execute();
          });
        } catch (error) {
          throw new ZelkovaError('internal', `The migration ${p.migration.id} failed. Earlier migrations stay applied.`, {
            migration: p.migration.id,
            applied: done,
          }, { cause: error });
        }
        done.push(p.migration.id);
      }
      await afterApply();
      return { applied: done };
    } finally {
      await sql`select pg_advisory_unlock(${lockKey}::bigint)`.execute(conn);
    }
  });
}
