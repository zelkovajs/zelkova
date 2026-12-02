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
export { migrateApplication, migrationStatus, moduleContributions, rewrapApplication, storeAccess } from './bootstrap.js';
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
export { DataContext, DataSource, DatabaseAdapter, Operation, StorageAdapter, configureAdapter, fileContext } from './data/index.js';
export { FileSystemAdapter } from './data/index.js';
export type { FileSystemConfig } from './data/index.js';
export type {
  AdapterCallContext,
  AdapterLifecycle,
  AdapterOperation,
  ConfiguredAdapter,
  DataAdapter,
  DataAdapterClient,
  FileAdapter,
  FileAdapterClient,
  FileContextOptions,
  FileInfo,
  FileObject,
  OperationContext,
  OperationOptions,
  PartialResult,
} from './data/index.js';
export { Context, Tool, fromOperation } from './tools/index.js';
export type { Effect, OperationTool, Registry, ToolClass, ToolContext, ToolDefinition, ToolOptions } from './tools/index.js';
export { LlmClient, ModelAdapterKind } from './llm/index.js';
export type {
  ConfigurableModel,
  ConfiguredModel,
  GenerateRequest,
  GenerateResult,
  ModelAdapter,
  ModelConfig,
  ModelRequest,
  ModelResponse,
  Usage,
} from './llm/index.js';
