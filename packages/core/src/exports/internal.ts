// The parts of the core that `@zelkovajs/cli` needs.
// `@zelkovajs/core/internal` exports this file. It is not a public API. Its names
// can change in any release, so application code must not import it.
export { createAccess } from '../access/index.js';
export { browserAdapterProblems } from '../browser-worker.js';
export { createIdentity } from '../identity/index.js';
export type { Account, AccountsTable, CreateOwnerInput } from '../identity/index.js';
export { createLogger } from '../logger/index.js';
export { envMasterKeyProvider, openSystemStore, readNewMasterKeyProvider } from '../store/index.js';
export type { ApplyResult, MasterKeyProvider, StoreConnection } from '../store/index.js';
// Milestone 7: `zelkova secrets export` and `zelkova secrets purge`, for the upgrade from
// v0.8.0 only. The release after milestone 7 removes them.
export { exportSecretsApplication, purgeSecretsApplication } from '../bootstrap.js';
