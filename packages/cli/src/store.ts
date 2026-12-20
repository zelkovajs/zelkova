import { loadConfig, migrateApplication, migrationStatus, moduleContributions, storeAccess } from '@zelkovajs/core';
import type { Configuration, RuntimeUpgrade, MigrationStatus, StoreAccess } from '@zelkovajs/core';
import type { StoreContribution } from '@zelkovajs/core/internal';
import { createIdentity } from '@zelkovajs/core/internal';
import type { Account, AccountsTable, CreateOwnerInput } from '@zelkovajs/core/internal';
import type { Kysely } from 'kysely';
import { createLogger } from '@zelkovajs/core/internal';
import { openSystemStore } from '@zelkovajs/core/internal';
import type { ApplyResult } from '@zelkovajs/core/internal';

import { overrideOf } from './context.js';
import type { CliContext } from './context.js';

const silent = (): void => {};

/** Step 1 of startup for a command: the configuration and the bootstrap variables. */
export async function bootstrap(context: CliContext): Promise<{ config: Configuration; access: StoreAccess }> {
  const config = await loadConfig({ cwd: context.cwd, env: context.env });
  return { config, access: await storeAccess(config, context.env, overrideOf(context), context.cwd) };
}

/**
 * Applies the migrations and runs the upgrade hooks. With `upgrade`, the hook of the
 * runtime cancels each unfinished run of a workflow version that the new code does not have.
 */
export async function applyMigrations(
  context: CliContext,
  config: Configuration,
  access: StoreAccess,
  upgrade?: RuntimeUpgrade,
  app: { contributions?: readonly StoreContribution[]; baseline?: string } = {},
): Promise<ApplyResult> {
  const out = context.out ?? silent;
  return migrateApplication({
    config,
    access,
    contributions: [
      ...moduleContributions({
        databaseUrl: access.databaseUrl,
        linkProviders: config.values.identity.linkProviders ?? [],
        chatAdapters: config.values.chat.adapters ?? [],
        ...(upgrade !== undefined ? { upgrade, out } : {}),
      }),
      ...(app.contributions ?? []),
    ],
    ...(app.baseline !== undefined ? { baseline: app.baseline } : {}),
    env: context.env,
    out: context.out ?? silent,
    onLockWait: () => context.print('A different zelkova migrate holds the lock zelkova.migrate. This command waits for it.'),
  });
}

export async function readMigrationStatus(
  config: Configuration,
  access: StoreAccess,
  app: readonly StoreContribution[] = [],
): Promise<MigrationStatus> {
  return migrationStatus({ config, access, contributions: [...moduleContributions({ databaseUrl: access.databaseUrl }), ...app] });
}

/**
 * Opens the store, the logger and identity, calls `fn`, and closes them again. The
 * store refuses to open while a migration is pending.
 */
export async function withIdentity<T>(
  context: CliContext,
  config: Configuration,
  access: StoreAccess,
  fn: (tools: {
    hasActiveOwner(): Promise<boolean>;
    createOwner(input: CreateOwnerInput): Promise<{ account: Account; inviteUrl: string }>;
    resetFactors(email: string): Promise<{ account: Account; inviteUrl: string }>;
  }) => Promise<T>,
): Promise<T> {
  const out = context.out ?? silent;
  const store = await openSystemStore({
    connection: access.connection,
    masterKeyProvider: access.masterKeyProvider,
    contributions: moduleContributions({ databaseUrl: access.databaseUrl }),
    settings: config.values.store,
    nodeEnv: context.env['NODE_ENV'],
    out,
  });
  let logger;
  try {
    logger = createLogger({ store, settings: { ...config.values.logs, stdout: false }, out });
  } catch (error) {
    await store.close();
    throw error;
  }
  store.attachLogger(logger);
  try {
    const identity = await createIdentity({
      store,
      logger,
      settings: { ...config.values.identity, publicUrl: config.values.server.publicUrl },
    });
    return await fn({
      async hasActiveOwner() {
        const db = store.db as unknown as Kysely<{ accounts: AccountsTable }>;
        const row = await db
          .selectFrom('accounts')
          .select('id')
          .where('system_role', '=', 'owner')
          .where('status', '=', 'active')
          .executeTakeFirst();
        return row !== undefined;
      },
      createOwner: (input) => identity.createOwner(input),
      resetFactors: (email) => identity.resetFactors(email),
    });
  } finally {
    await logger.close();
    await store.close();
  }
}
