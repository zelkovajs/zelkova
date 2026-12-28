// The decorator metadata of application classes needs `Reflect.metadata`. Application
// code imports this package before it declares a class, so this import comes first.
import 'reflect-metadata';

// The application module, configuration and startup.
export { ZelkovaModule, Injectable, moduleOptionsOf } from './module.js';
export type { Constructor, ZelkovaModuleOptions } from './module.js';
export { setting, SettingRef } from './setting.js';
export { CONFIG_FILE, ENV_PREFIX, GIVEN_VALUES, defineConfig, envName, leafPaths, loadConfig } from './config.js';
export type { ConfigSource, Configuration, Environment, LoadConfigOptions } from './config.js';
export { APP_SETTING_DEFAULTS } from './config-schema.js';
export type { AppSettingsInput, ZelkovaConfig, ZelkovaConfigInput } from './config-schema.js';
export { Container, METADATA_SETTINGS } from './container.js';
export { EXIT_CODES, ShutdownError, StartupError, exitCodeOf } from './errors.js';
export type { ExitCode } from './errors.js';
export { Zelkova, checkApplication, readRuntimeUpgrade } from './application.js';
export type {
  CheckOptions,
  CheckResult,
  CreateOptions,
  ExecutorDeps,
  RunningModules,
  RuntimeUpgradeOptions,
  StartedApplication,
  ZelkovaApplication,
} from './application.js';
export { readApplicationModule } from './inspect.js';
export { METRIC_NAMES, TELEMETRY_SETTING_DEFAULTS, metricsUrl } from './telemetry.js';
export type { TelemetrySettingsInput } from './telemetry.js';
export type { RuntimeUpgrade, UpgradeWorkflow } from './runtime/index.js';
export type { SqlMigration } from './store/index.js';
export { migrateApplication, migrationStatus, moduleContributions, rewrapApplication, storeAccess } from './bootstrap.js';
export { KEYS_RESET_REASON, resetApplication } from './keys-reset.js';
export type { ResetApplicationOptions, ResetReport } from './keys-reset.js';
export type {
  ContributionOptions,
  CustomExecutorRetention,
  MigrationStatus,
  RewrapApplicationOptions,
  StoreAccess,
  StoreAccessOverride,
} from './bootstrap.js';

// What application code imports, from the module that owns it.
export { ZelkovaError } from './contracts/index.js';
export type { Duration, Permission, RunId } from './contracts/index.js';
export { NonRetryableError, Workflow } from './runtime/index.js';
export type { StepOptions, WorkflowContext, WorkflowOptions } from './runtime/index.js';
export { defineRoles } from './access/index.js';
export type { RoleDefinition } from './access/index.js';
export { DataContext, DataSource, Operation, fileContext } from './data/index.js';
export { FileSystemAdapter } from './data/index.js';
export type { FileSystemConfig } from './data/index.js';
export type {
  ContextClass,
  DataAdapterClient,
  FileAdapterClient,
  FileContextOptions,
  OperationContext,
  OperationOptions,
  PartialResult,
} from './data/index.js';
export { Context, Tool, fromOperation } from './tools/index.js';
export type { Effect, OperationTool, Registry, ToolClass, ToolContext, ToolDefinition, ToolOptions } from './tools/index.js';
export { LlmClient } from './llm/index.js';
export type { GenerateRequest, GenerateResult, Usage } from './llm/index.js';
// `@zelkovajs/adapter-kit/contracts` owns the contracts of each adapter. Application code
// uses these five types of the kit, so this package exports them again.
export type { ConfiguredAdapter, ConfiguredModel, FileInfo, FileObject, ModelImage } from '@zelkovajs/adapter-kit/contracts';
