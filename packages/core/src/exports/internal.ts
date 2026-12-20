// The parts of the core that `@zelkovajs/cli` needs.
// `@zelkovajs/core/internal` exports this file. It is not a public API. Its names
// can change in any release, so application code must not import it.
export { createAccess } from '../access/index.js';
export { browserAdapterProblems } from '../browser-worker.js';
export { createIdentity } from '../identity/index.js';
export type { Account, AccountsTable, CreateOwnerInput } from '../identity/index.js';
export { createLogger } from '../logger/index.js';
export { envMasterKeyProvider, openSystemStore, readNewMasterKeyProvider } from '../store/index.js';
export type { ApplyResult, MasterKeyProvider, StoreConnection, StoreContribution } from '../store/index.js';
// Milestone 7: `zelkova secrets export` and `zelkova secrets purge`, for a move of the
// values of the table `secrets` to a different store (#712).
export { exportSecretsApplication, purgeSecretsApplication } from '../bootstrap.js';
// Issue #800: `zelkova migrate` applies the application migrations of each target database.
export {
  adapterMigrateConnection,
  adapterMigrationStatus,
  appContributions,
  migrateAdapterDatabase,
  migrateUrlVariable,
  readApplicationMigrations,
} from '../app-migrations.js';
export type { AdapterMigrations, AppMigrations } from '../app-migrations.js';
