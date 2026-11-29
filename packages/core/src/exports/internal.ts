// The parts of the core that `@zelkovajs/cli` needs.
// `@zelkovajs/core/internal` exports this file. It is not a public API. Its names
// can change in any release, so application code must not import it.
export { createAccess } from '../access/index.js';
export { createIdentity } from '../identity/index.js';
export type { Account, AccountsTable, CreateOwnerInput } from '../identity/index.js';
export { createLogger } from '../logger/index.js';
export { envMasterKeyProvider, openSystemStore, readNewMasterKeyProvider } from '../store/index.js';
export type { ApplyResult, MasterKeyProvider, StoreConnection } from '../store/index.js';
