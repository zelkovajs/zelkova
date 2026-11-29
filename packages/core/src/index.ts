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
export { Zelkova, checkApplication } from './application.js';
export type {
  CheckOptions,
  CheckResult,
  CreateOptions,
  ExecutorDeps,
  RunningModules,
  StartedApplication,
  ZelkovaApplication,
} from './application.js';
export { readApplicationModule } from './inspect.js';
export { METRIC_NAMES, TELEMETRY_SETTING_DEFAULTS, metricsUrl } from './telemetry.js';
export type { TelemetrySettingsInput } from './telemetry.js';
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
export { ZelkovaError } from '@zelkovajs/contracts';
export type { Duration, Permission, RunId } from '@zelkovajs/contracts';
export { NonRetryableError, Workflow } from '@zelkovajs/runtime';
export type { StepOptions, WorkflowContext, WorkflowOptions } from '@zelkovajs/runtime';
export { defineRoles } from '@zelkovajs/access';
export type { RoleDefinition } from '@zelkovajs/access';
export { DataContext, DataSource, DatabaseAdapter, Operation, configureAdapter } from '@zelkovajs/data';
export type {
  AdapterCallContext,
  AdapterLifecycle,
  AdapterOperation,
  ConfiguredAdapter,
  DataAdapter,
  DataAdapterClient,
  OperationContext,
  OperationOptions,
  PartialResult,
} from '@zelkovajs/data';
export { fromOperation } from '@zelkovajs/tools';
export type { ToolDefinition } from '@zelkovajs/tools';
export { LlmClient, ModelAdapterKind } from '@zelkovajs/llm';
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
} from '@zelkovajs/llm';
