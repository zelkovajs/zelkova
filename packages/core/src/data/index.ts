// `@zelkovajs/adapter-kit/contracts` exports the contracts of an adapter, so this module
// does not export them again.
export { defineAdapters } from './adapters.js';
export type { AdapterDefinition, AdapterRegistry } from './adapters.js';
export { DataContext, DataSource, Operation, contextOf, dataSourcesOf, operationsOf } from './contexts.js';
export type {
  ContextClass,
  DataAdapterClient,
  DataContextOptions,
  DataSourceUse,
  OperationContext,
  OperationOptions,
  PartialResult,
} from './contexts.js';
export { defineContexts } from './registry.js';
export type { ContextDefinition, ContextRegistry, DefineContextsOptions, OperationDefinition } from './registry.js';
export { PARTIAL_CODES, createData } from './data.js';
export type { DataModule, DataOptions } from './data.js';
export { currentCallScope, withCallScope } from './scope.js';
export type { CallScope } from './scope.js';
export type { FileAdapterClient } from './contexts.js';
export { checkPath, checkPrefix, fileContext, fileContextOf, prefixProblem, routeOf } from './files.js';
export type { FileContextMeta, FileContextOptions, FileRoute } from './files.js';
export { DATA_SETTING_DEFAULTS, resolveDataSettings } from './settings.js';
export type { DataSettings, DataSettingsInput } from './settings.js';
export { FS_TEMP_PREFIX, FileSystemAdapter } from './fs-storage.js';
export type { FileSystemConfig } from './fs-storage.js';
