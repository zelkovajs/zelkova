import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ZelkovaError, parseDuration, standardOutput, systemClock, timerMs, writeLine } from './contracts/index.js';
import type { Clock, OutputLine, Permission, Timer } from './contracts/index.js';
import { checkRoles, createAccess } from './access/index.js';
import type { DeclaredPermissions, RunningAccess } from './access/index.js';
import { CheckSession, browserBuiltIns, browserOriginWarnings, browserPermissions, createBrowser, defineBrowserConnections, resolveBrowserSettings } from './browser/index.js';
import type { BrowserDeclaration, RunningBrowser } from './browser/index.js';
import { createChat, injectFetch, resolveChatSettings, startChatAdapters } from './chat/index.js';
import type { ChatSessionManager, LocalChatAdapters } from './chat/index.js';
import { CONSOLE_ROOT } from './console.js';
import { createData, defineAdapters, defineContexts } from './data/index.js';
import type { AdapterRegistry, ContextRegistry } from './data/index.js';
import type { BrowserConnectionAdapter, ConfiguredAdapter, SecretStoreAdapter } from '@zelkovajs/adapter-kit/contracts';
import { createIdentity } from './identity/index.js';
import type { ClientMetadataFetch, IdentityModule } from './identity/index.js';
import { checkModels, createLlm, resolveLlmSettings } from './llm/index.js';
import type { RunningLlm } from './llm/index.js';
import type { ConfiguredModel } from '@zelkovajs/adapter-kit/contracts';
import { createLogger } from './logger/index.js';
import type { RunningLogger } from './logger/index.js';
import { createRuntime, dbosExecutor, defineWorkflows, resolveRuntimeSettings, runHooks, runStarters } from './runtime/index.js';
import type { ExecutorFactory, RuntimeUpgrade, RunExecutionOptions, RunningRuntime, WorkflowInstance, WorkflowRegistry } from './runtime/index.js';
import { createScheduler, resolveSchedulerSettings } from './scheduler/index.js';
import type { RunningScheduler } from './scheduler/index.js';
import { createServer } from './server/index.js';
import type { ConsoleSettingsInput, RunningServer } from './server/index.js';
import { BROWSER_WORKER_SECRET, browserAdapterProblems, browserWorkerProblems, browserWorkerWarning } from './browser-worker.js';
import { checkStoreEnvironment, readsBootstrapVariables, openSystemStore, readSecretStore, startRetentionJob, tryHoldAdvisoryLock } from './store/index.js';
import type { SecretStoreChoice } from './store/index.js';
import type { HeldLock, MasterKeyProvider, OpenSystemStore, SqlMigration, StoreConnection, StoreContribution } from './store/index.js';
import { chatClient, createTools, defineTools, mergeDeclared, modelClient, runtimeTools } from './tools/index.js';
import type { ModelToolSet, ToolRegistry, ToolsModule } from './tools/index.js';
import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';

import { appContributions, appMigrationsOf } from './app-migrations.js';
import { moduleContributions, storeAccess } from './bootstrap.js';
import type { CustomExecutorRetention } from './bootstrap.js';
import type { StoreAccess } from './bootstrap.js';
import { consoleRootDir, loadConfig } from './config.js';
import type { Configuration, Environment } from './config.js';
import { Container } from './container.js';
import { ShutdownError, StartupError, problemsOf } from './errors.js';
import { stopIfReading } from './inspect.js';
import { instanceIdOf } from './instance-id.js';
import { moduleOptionsOf } from './module.js';
import type { Constructor, ZelkovaModuleOptions } from './module.js';
import { resolveSettingRefs } from './setting.js';
import { startTelemetry } from './telemetry.js';
import type { AdapterAvailability, TelemetrySources } from './telemetry.js';

// `ZelkovaApplication` is copied from SPECS.md, section "Application, configuration,
// and command line", part "2. Public interface". `config` is an addition.

export interface ZelkovaApplication {
  start(): Promise<void>;
  /** Also runs on SIGTERM and SIGINT. */
  stop(): Promise<void>;
  /** ZELKOVA_APP_VERSION, else the project's package.json version. */
  readonly version: string;
  /** The configuration in effect. */
  readonly config: Configuration;
}

/** What the executor of the runtime needs from the application. */
export interface ExecutorDeps {
  /** The ID of this instance. It stays the same across restarts. DBOS uses it as the executor ID. */
  instanceId: string;
  /** `ZELKOVA_DATABASE_URL`, or `null` when a test gives the connection. */
  databaseUrl: string | null;
  instantiate: NonNullable<RunExecutionOptions['instantiate']>;
  tools: NonNullable<RunExecutionOptions['tools']>;
  out: OutputLine;
}

/**
 * The options of `Zelkova.create`. An application gives none of them. The CLI and the
 * tests give the ones that they need.
 */
export interface CreateOptions {
  /** The project root. The default is the current directory. */
  cwd?: string;
  /** The default is `process.env`. */
  env?: Environment;
  /** The values of a configuration file, in place of `zelkova.config.ts`. The testing module gives them. */
  config?: Record<string, unknown>;
  /** The store connection. The default connects to `ZELKOVA_DATABASE_URL`. A test gives an embedded PostgreSQL. */
  connection?: StoreConnection;
  /** The default reads the master key settings from the environment. */
  masterKeyProvider?: MasterKeyProvider;
  /**
   * The secret store adapter. The default reads `ZELKOVA_SECRET_STORE` from the
   * environment, and an unset variable means the `database` store. A test gives a fake store,
   * and the core then loads no package.
   */
  secretStore?: SecretStoreAdapter;
  /** Makes the executor of the runtime. The default is the DBOS executor. A test gives `memoryExecutor`. */
  executor?: (deps: ExecutorDeps) => ExecutorFactory;
  /**
   * With `executor`, the hook that deletes the saved state of that executor for each
   * expired run. The default is no hook. The DBOS executor has its own hook, so the
   * application ignores this option without `executor`.
   */
  beforeDeleteRuns?: CustomExecutorRetention['beforeDeleteRuns'];
  /**
   * The directory of the console files. `null` serves no console. It wins over the
   * settings `console.enabled` and `console.root`, which an application uses. Without
   * the option and the settings, the web server serves the built-in console.
   */
  consoleRoot?: string | null;
  /** The address that the web server binds. The default is `0.0.0.0`. */
  host?: string;
  /** The default is `true`: SIGTERM and SIGINT stop the application, and the process then exits. */
  handleSignals?: boolean;
  /**
   * True to allow each registered model that has no `model_settings` row yet. The testing
   * module gives `true`. The default is `true` under `zelkova dev`, which sets `ZELKOVA_DEV`,
   * and `false` otherwise. Then an administrator allows each new model.
   */
  allowNewModels?: boolean;
  clock?: Clock;
  /**
   * The clock of the checks of the lock on the instance ID, of the heartbeat and of the
   * sweeper. The default is `clock`. A test that moves `clock` itself can give a
   * different clock here.
   */
  instanceLockClock?: Clock;
  /**
   * Wraps the tool set of each model call. The testing module gives a wrapper that records
   * each tool call of a model. The default is no wrapper.
   */
  modelTools?: (toolSet: ModelToolSet) => ModelToolSet;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
  /** Replaces the OTLP exporter of the metrics. A test gives an exporter that keeps each export. */
  metricExporter?: PushMetricExporter;
  /**
   * The fetch transport of the Client ID Metadata Documents of OAuth clients. The default
   * accepts only a public HTTPS client ID. `startTestInstance` gives a transport that
   * answers a client ID on a `.test` host in process.
   */
  clientMetadataFetch?: ClientMetadataFetch;
  /**
   * The filter proxy of a local test worker, for `BrowserWorker.proxy` (#418). The default
   * is the proxy in the worker container. `startTestInstance` gives the proxy of
   * `startTestWorker`.
   */
  browserWorkerProxy?: string;
}

/** The modules of a running instance, for tests. */
export interface RunningModules {
  store: OpenSystemStore;
  logger: RunningLogger;
  identity: IdentityModule;
  access: RunningAccess;
  llm: RunningLlm | null;
  runtime: RunningRuntime;
  chat: ChatSessionManager;
  scheduler: RunningScheduler;
  /** Milestone 7: the browser module. */
  browser: RunningBrowser;
  server: RunningServer;
}

/** A started application. `modules()` is for tests and for the commands of the CLI. */
export interface StartedApplication extends ZelkovaApplication {
  modules(): RunningModules | null;
}

interface Registries {
  adapters: AdapterRegistry;
  contexts: ContextRegistry;
  tools: ToolRegistry;
  workflows: WorkflowRegistry;
  models: Readonly<Record<string, ConfiguredModel>>;
  roles: Parameters<typeof checkRoles>[0];
  /** The browser connections of the browser adapters. */
  browser: BrowserDeclaration[];
  container: Container;
  /** The application migrations for the system store. */
  migrations: SqlMigration[];
}

export const Zelkova = {
  /**
   * Startup steps 1 to 3: it loads and validates the configuration, reads the
   * application module, builds the registries and checks the roles.
   * @throws {StartupError} with the exit code 2 and every problem that it found.
   */
  async create(appModule: Constructor | object, options: CreateOptions = {}): Promise<StartedApplication> {
    stopIfReading(appModule);
    const cwd = options.cwd ?? process.cwd();
    const env = options.env ?? process.env;
    const out = options.out ?? standardOutput;

    // Step 1.
    const config = await loadConfig({
      cwd,
      env,
      ...(options.config !== undefined ? { values: options.config } : {}),
      ...(options.consoleRoot !== undefined ? { consoleRoot: options.consoleRoot } : {}),
    });
    const access = await storeAccess(config, env, options, cwd);
    const workerProblems = browserWorkerProblems(config, env);
    if (workerProblems.length > 0) throw new StartupError(1, workerProblems);
    const workerWarning = browserWorkerWarning(config);
    if (workerWarning !== undefined) writeLine(out, 'browser', 'warn', workerWarning);
    const secretStore = options.secretStore ?? (await secretStoreOf(env, cwd));
    const instanceId = instanceIdOf(cwd, env);

    // Steps 2 and 3.
    const registries = buildRegistries(optionsOfModule(appModule), config, out);
    for (const warning of browserOriginWarnings(registries.browser)) writeLine(out, 'browser', 'warn', warning);
    return createApplication({ options, config, access, secretStore, registries, version: versionOf(cwd, env), instanceId, out, env });
  },
};

/**
 * Reads `ZELKOVA_SECRET_STORE`, as startup step 1 does for an instance. The store
 * connects to nothing.
 * @throws {StartupError} at step 1 for the `env` store in production, an unknown store,
 *   or a project without the package of the store.
 */
async function secretStoreOf(env: Environment, cwd: string): Promise<SecretStoreChoice> {
  try {
    return await readSecretStore(env, cwd);
  } catch (error) {
    throw new StartupError(1, [(error as Error).message], { cause: error });
  }
}

/** The options of `checkApplication`. */
export interface CheckOptions {
  /** The project root. The default is the current directory. */
  cwd?: string;
  /** The default is `process.env`. */
  env?: Environment;
  /** The values of a configuration file, in place of `zelkova.config.ts`. */
  config?: Record<string, unknown>;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
}

/** What `checkApplication` found in an application with no problem. */
export interface CheckResult {
  config: Configuration;
  /** The number of workflows, tools and models in the registries. */
  counts: { workflows: number; tools: number; models: number };
}

/**
 * The logic of `zelkova check`: startup steps 1 to 3, as `Zelkova.create` runs them.
 * It connects to no database and to no key service. If no bootstrap variable is set,
 * the check reads none. So CI needs no database URL and no master key. If one is set,
 * the check reads all of them with the rules of startup step 1. Then a problem stops
 * the check at step 1, as it stops startup. The application module comes from
 * `readApplicationModule`.
 * @throws {StartupError} with the exit code 2 and every problem of the first step that failed.
 */
export async function checkApplication(moduleOptions: ZelkovaModuleOptions, options: CheckOptions = {}): Promise<CheckResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  // Step 1.
  const config = await loadConfig({ cwd, env, ...(options.config !== undefined ? { values: options.config } : {}) });
  const bootstrapProblems = await checkStoreEnvironment(env, cwd);
  if (readsBootstrapVariables(env)) bootstrapProblems.push(...browserWorkerProblems(config, env));
  if (bootstrapProblems.length > 0) throw new StartupError(1, bootstrapProblems);
  instanceIdOf(cwd, env);
  // Steps 2 and 3.
  const registries = buildRegistries(moduleOptions, config, options.out ?? standardOutput);
  return {
    config,
    counts: {
      workflows: registries.workflows.all().length,
      tools: registries.tools.names().size,
      models: Object.keys(registries.models).length,
    },
  };
}

/** The options of `readRuntimeUpgrade`. */
export interface RuntimeUpgradeOptions {
  /** The project root. The default is the current directory. */
  cwd?: string;
  /** The default is `process.env`. */
  env?: Environment;
  /** Receives each line for standard output. The default writes to standard output. */
  out?: OutputLine;
}

/**
 * Reads what the upgrade hook of the runtime needs from the new code: each workflow
 * with its version, and `runtime.defaultRetention`. `zelkova migrate` gives the value
 * to `moduleContributions`. Only the checks of the configuration and of the workflows
 * run, so a problem of a role or a tool does not stop the migrations.
 * @throws {StartupError} with the exit code 2 for a problem of the configuration or of a workflow.
 */
export async function readRuntimeUpgrade(moduleOptions: ZelkovaModuleOptions, options: RuntimeUpgradeOptions = {}): Promise<RuntimeUpgrade> {
  const config = await loadConfig({ cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env });
  let workflows: WorkflowRegistry;
  try {
    // The built-in workflows count too, so the hook keeps their runs.
    workflows = defineWorkflows(moduleOptions.workflows ?? [], {
      builtIns: browserBuiltIns(moduleOptions.adapters ?? {}),
      out: options.out ?? standardOutput,
    });
  } catch (error) {
    throw new StartupError(2, problemsOf(error), { cause: error });
  }
  return {
    workflows: workflows.all().map(({ name, version, retentionMs }) => ({ name, version, retentionMs })),
    defaultRetentionMs: resolveRuntimeSettings(config.values.runtime).defaultRetentionMs,
  };
}

/** The options of the application module class. */
function optionsOfModule(appModule: Constructor | object): ZelkovaModuleOptions {
  const options = moduleOptionsOf(appModule);
  if (options === undefined) {
    const name = (appModule as { name?: string }).name ?? 'anonymous';
    throw new StartupError(2, [`The class ${name} has no @ZelkovaModule decorator.`]);
  }
  return options;
}

/** Step 2 and step 3 of startup. All problems of both steps go out together. */
function buildRegistries(options: ZelkovaModuleOptions, config: Configuration, out: OutputLine): Registries {
  const problems: string[] = [];
  const workflowClasses = options.workflows ?? [];
  const providers = options.providers ?? [];
  const contextClasses = options.contexts ?? [];
  const roles = options.roles ?? {};

  // `setting('app.*')` values in the config of each adapter and each model.
  const read = (path: string): unknown => config.get(path);
  const adapterInput: Record<string, ConfiguredAdapter> = {};
  for (const [name, configured] of Object.entries(options.adapters ?? {})) {
    adapterInput[name] = { ...configured, config: resolveSettingRefs(configured?.config, read, `The adapter "${name}"`, problems) };
  }
  const models: Record<string, ConfiguredModel> = {};
  for (const [name, configured] of Object.entries(options.models ?? {})) {
    models[name] = { ...configured, config: resolveSettingRefs(configured?.config, read, `The model "${name}"`, problems) as object };
  }

  // A class tool may not use @DataSource, so the placement check of the contexts reads them too.
  const toolClasses = (options.tools ?? []).filter((tool) => typeof tool === 'function');
  const attempt = <T>(fn: () => T): T | null => {
    try {
      return fn();
    } catch (error) {
      problems.push(...problemsOf(error));
      return null;
    }
  };
  const adapters = attempt(() => defineAdapters(adapterInput));
  const browser = attempt(() => defineBrowserConnections(adapterInput));
  const appMigrations = attempt(() => appMigrationsOf(options.migrations ?? [], adapterInput));
  const contexts = adapters === null ? null : attempt(() =>
    defineContexts(contextClasses, { adapters, others: [...workflowClasses, ...providers, ...toolClasses], models: Object.keys(models) }),
  );
  const tools = contexts === null ? null : attempt(() => defineTools(options.tools ?? [], { contexts, others: [...workflowClasses, ...providers, ...contextClasses] }));
  const workflows = attempt(() =>
    defineWorkflows(workflowClasses, { ...(tools !== null ? { tools: tools.names() } : {}), builtIns: browserBuiltIns(adapterInput), out }),
  );
  // An application with no models starts with no LLM provider.
  if (Object.keys(models).length > 0) problems.push(...checkModels(models, resolveLlmSettings(config.values.llm)));
  const chatModel = attempt(() => resolveChatSettings(config.values.chat).model);
  if (chatModel !== null && chatModel !== undefined && !Object.hasOwn(models, chatModel)) {
    problems.push(`The setting chat.model names "${chatModel}", which is not a registered model.`);
  }
  attempt(() => resolveSchedulerSettings(config.values.scheduler));
  attempt(() => resolveBrowserSettings(config.values.browser));
  problems.push(...browserAdapterProblems(adapterInput, config));

  const container = new Container({
    workflows: workflowClasses,
    providers,
    contexts: contextClasses,
    adapters: Object.values(adapterInput).map((a) => a?.adapter).filter((a) => a !== undefined),
    hasModels: Object.keys(models).length > 0,
  });
  problems.push(...container.check());

  // Step 3: the declared permissions, and the checks of access management on the roles.
  // A tool declares the permissions of its operation, so the roles check can run
  // without the tool registry. Without the contexts or the workflows, it cannot.
  if (contexts !== null && workflows !== null) {
    const parts = [workflows.declared(), contexts.declared(), modelPermissions(models)];
    if (tools !== null) parts.push(tools.declared());
    if (browser !== null) parts.push(browserPermissions(browser));
    const declared = mergeDeclared(...parts);
    problems.push(...checkRoles(roles, declared).problems);
  }
  if (problems.length > 0) throw new StartupError(2, problems);
  return {
    adapters: adapters!,
    contexts: contexts!,
    tools: tools!,
    workflows: workflows!,
    models,
    roles,
    browser: browser!,
    container,
    migrations: appMigrations!.store,
  };
}

/** Each data and storage adapter of access management, and each model of the LLM provider. */
function adapterAvailability(
  started: { access?: RunningAccess; llm?: RunningLlm },
  models: Readonly<Record<string, ConfiguredModel>>,
): AdapterAvailability[] {
  const list: AdapterAvailability[] = [];
  for (const connection of started.access?.connections() ?? []) {
    list.push({ adapter: connection.adapter, type: 'data', available: connection.status === 'available' });
  }
  if (started.llm !== undefined) {
    for (const name of Object.keys(models)) list.push({ adapter: name, type: 'model', available: started.llm.available(name) });
  }
  return list;
}

/** The value of `ZELKOVA_DEV` that `zelkova dev` gives to the application process. */
export const DEV_MODE_VALUE = '1';

/**
 * True if `zelkova dev` started the process: `ZELKOVA_DEV` is `1`. The variable has no
 * effect when `NODE_ENV` is `production`, so a production instance never allows a new model by itself.
 */
export function devMode(env: Environment): boolean {
  return env['ZELKOVA_DEV'] === DEV_MODE_VALUE && env['NODE_ENV'] !== 'production';
}

/** `model:<name>` for each model. */
function modelPermissions(models: Readonly<Record<string, ConfiguredModel>>): DeclaredPermissions {
  const declared = new Map<Permission, string[]>();
  for (const name of Object.keys(models)) declared.set(`model:${name}`, [`model:${name}`]);
  return { all: () => declared };
}

/** ZELKOVA_APP_VERSION, else the version in the package.json of the project, else `0.0.0`. */
function versionOf(cwd: string, env: Environment): string {
  const fromEnv = env['ZELKOVA_APP_VERSION'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    // No package.json: the version stays unknown.
  }
  return '0.0.0';
}

interface ApplicationParts {
  options: CreateOptions;
  config: Configuration;
  access: StoreAccess;
  secretStore: SecretStoreChoice;
  registries: Registries;
  version: string;
  /** `ZELKOVA_INSTANCE_ID`, else an ID from the host name and the project root. */
  instanceId: string;
  out: OutputLine;
  env: Environment;
}

/**
 * The directory of the console files, or `null` for no console. The `consoleRoot`
 * option of a test wins. Then `console.enabled` and `console.root` decide.
 */
function consoleRootOf(options: CreateOptions, settings: ConsoleSettingsInput): string | null {
  const cwd = options.cwd ?? process.cwd();
  // Startup step 1 checks the same directory, so a relative path also starts at `cwd`.
  if (options.consoleRoot !== undefined) return options.consoleRoot === null ? null : consoleRootDir(cwd, options.consoleRoot);
  if (settings.enabled === false) return null;
  if (settings.root === undefined) return CONSOLE_ROOT;
  return consoleRootDir(cwd, settings.root);
}

function createApplication(parts: ApplicationParts): StartedApplication {
  const { options, config, access, registries, out, env } = parts;
  const values = config.values;
  const shutdownTimeoutMs = parseDuration(values.app.shutdownTimeout);
  const clockOption = options.clock !== undefined ? { clock: options.clock } : {};
  const quiet = { out };

  let modules: RunningModules | null = null;
  let state: 'created' | 'starting' | 'started' | 'stopping' | 'stopped' = 'created';
  /** The close function of each started module, in start order. `stop` calls them in reverse. */
  let stoppers: { name: string; stop: () => Promise<void> }[] = [];
  let stopping: Promise<void> | null = null;
  let removeSignals: (() => void) | null = null;

  // The contribution follows the executor. A custom executor does not start DBOS, so
  // its `runs` target must not call DBOS.
  const customExecutor: CustomExecutorRetention | undefined =
    options.executor === undefined ? undefined : { beforeDeleteRuns: options.beforeDeleteRuns };
  const contributions: StoreContribution[] = [
    ...moduleContributions({
      databaseUrl: access.databaseUrl,
      ...(customExecutor !== undefined ? { customExecutor } : {}),
      bindings: registries.adapters.bindings(),
      models: registries.models,
      linkProviders: values.identity.linkProviders ?? [],
      chatAdapters: values.chat.adapters ?? [],
    }),
    ...appContributions(registries.migrations),
  ];

  /** Stops each started module in reverse order. A failure of one module does not stop the others. */
  const stopModules = async (): Promise<void> => {
    const list = stoppers;
    stoppers = [];
    for (const { name, stop } of list.reverse()) {
      try {
        await stop();
      } catch (error) {
        writeLine(out, 'app', 'error', 'A module failed to stop.', { module: name, error: (error as Error).message });
      }
    }
  };

  /** With its own signal handlers, the application owns the process, so it ends the process. */
  const exitIfOwner = (code: number): void => {
    if (options.handleSignals !== false) process.exit(code);
  };

  const app: StartedApplication = {
    version: parts.version,
    config,
    modules: () => modules,

    async start() {
      if (state !== 'created') throw new StartupError(4, ['The application started before. Create a new one.'], { exitCode: 1 });
      state = 'starting';
      let step = 4;
      try {
        // Step 4: the system store refuses pending migrations and unwraps the data keys.
        const store = await openSystemStore({
          connection: access.connection,
          masterKeyProvider: access.masterKeyProvider,
          secretStore: parts.secretStore,
          instanceId: parts.instanceId,
          contributions,
          settings: values.store,
          nodeEnv: env['NODE_ENV'],
          ...clockOption,
          ...quiet,
        });
        stoppers.push({ name: 'store', stop: () => store.close() });
        // The metrics start after the store, because the run gauges read it. They stop
        // just before the store closes, so the last export still reads the runs.
        // An adapter that closes at shutdown leaves the gauge, so the last export does not report it as unavailable.
        const started: { runtime?: RunningRuntime; access?: RunningAccess; llm?: RunningLlm } = {};
        const sources: TelemetrySources = {
          runGauges: () => started.runtime?.gauges() ?? null,
          adapters: () => adapterAvailability(started, registries.models),
        };
        const telemetry = startTelemetry({
          settings: values.telemetry,
          instanceId: parts.instanceId,
          version: parts.version,
          workflows: registries.workflows.all().map((workflow) => workflow.name),
          models: Object.keys(registries.models),
          sources,
          out,
          ...(options.metricExporter !== undefined ? { exporter: options.metricExporter } : {}),
        });
        const { metrics } = telemetry;
        stoppers.push({ name: 'telemetry', stop: () => telemetry.stop() });
        const instanceLock = watchInstanceLock({
          store,
          instanceId: parts.instanceId,
          lock: await holdInstanceLock(store, parts.instanceId),
          clock: options.instanceLockClock ?? options.clock ?? systemClock,
          out,
          onTaken: () => {
            // A different instance runs with this ID, so this instance stops. The exit code is 1.
            app.stop().then(
              () => exitIfOwner(1),
              (error: unknown) => {
                writeLine(out, 'app', 'error', (error as Error).message);
                exitIfOwner(1);
              },
            );
          },
        });
        stoppers.push({ name: 'instance lock', stop: () => instanceLock.stop() });

        // Step 5: the logger, then identity.
        step = 5;
        const logger = createLogger({ store, settings: values.logs, metrics, ...clockOption, ...quiet });
        store.attachLogger(logger);
        // The spec flushes the logger after the runtime stops and before the adapters close.
        let loggerClosed = false;
        const closeLogger = async (): Promise<void> => {
          if (loggerClosed) return;
          loggerClosed = true;
          await logger.close();
        };
        stoppers.push({ name: 'logger', stop: closeLogger });
        const identity = await createIdentity({
          store,
          logger,
          settings: { ...values.identity, publicUrl: values.server.publicUrl },
          ...clockOption,
          ...(options.clientMetadataFetch !== undefined ? { clientMetadataFetch: options.clientMetadataFetch } : {}),
        });
        // The factor rule ends each old session of an administrator with no factor. Each
        // start runs this step before the entry points open, so an instance of the old
        // version in a rolling restart cannot keep such a session past the next start.
        const ended = await identity.endSessionsWithoutFactor();
        if (ended > 0) {
          writeLine(out, 'identity', 'info', 'The factor rule ended the sessions of administrators with no factor.', { sessions: ended });
        }

        // Step 6: access management opens the data adapters. Then the LLM provider opens the model adapters.
        step = 6;
        // Each browser adapter gets the port of the browser module through `bind`, before
        // its `open`. So the module exists before access management. It reads access
        // management only in a call, after startup. It starts at step 7.
        const browser = createBrowser({
          store,
          connection: access.connection,
          logger,
          access: {
            scope: (fn) => accessModule.scope(fn),
            require: (...args) => accessModule.require(...args),
            effectivePermissions: (caller) => accessModule.effectivePermissions(caller),
          },
          declarations: registries.browser,
          settings: values.browser,
          instanceId: parts.instanceId,
          publicUrl: values.server.publicUrl,
          ...clockOption,
          ...quiet,
        });
        const { maxDownloadBytes, workerIdleTimeoutMs, workerConnectTimeoutMs, workerMaxAgeMs } = resolveBrowserSettings(values.browser);
        const adapterSettings = {
          maxDownloadBytes,
          workerConnectTimeoutMs,
          ...(workerIdleTimeoutMs !== undefined ? { workerIdleTimeoutMs } : {}),
          ...(workerMaxAgeMs !== undefined ? { workerMaxAgeMs } : {}),
        };
        const bindBrowser = (connection: string, instance: BrowserConnectionAdapter): void => {
          const url = values.browser.workerUrl;
          const secret = env[BROWSER_WORKER_SECRET];
          // Startup steps 1 and 2 refuse a browser adapter without them, so this is a defect.
          if (url === undefined || secret === undefined) throw new ZelkovaError('internal', 'The browser worker has no URL or no secret.');
          const proxy = options.browserWorkerProxy;
          const driver = instance.bind(browser.sessionsFor(connection), { url, secret, ...(proxy !== undefined ? { proxy } : {}) }, adapterSettings);
          browser.drivers.set(connection, driver);
        };
        const accessModule = await createAccess({
          roles: registries.roles,
          declared: mergeDeclared(
            registries.workflows.declared(),
            registries.contexts.declared(),
            registries.tools.declared(),
            modelPermissions(registries.models),
            browserPermissions(registries.browser),
          ),
          identity: identity.roles,
          logger,
          secrets: store.secrets,
          bindings: registries.adapters.bindings(bindBrowser),
          settings: values.access,
          ...clockOption,
          ...quiet,
        });
        stoppers.push({
          name: 'access',
          stop: () => {
            delete started.access;
            return accessModule.close();
          },
        });
        started.access = accessModule;
        identity.attachAccess(accessModule);
        let llm: RunningLlm | null = null;
        // The tools module starts in step 7, after the provider. A model call runs only
        // after startup, so the model client reads the module at the call.
        const late: { tools?: ToolsModule } = {};
        if (Object.keys(registries.models).length > 0) {
          const provider = await createLlm({
            models: registries.models,
            settings: values.llm,
            secrets: store.secrets,
            secretChanges: store,
            store,
            access: accessModule,
            workflows: new Set(registries.workflows.all().map((workflow) => workflow.name)),
            allowNewModels: options.allowNewModels ?? devMode(env),
            logger,
            metrics,
            ...clockOption,
            ...quiet,
          });
          llm = provider;
          stoppers.push({
            name: 'llm',
            stop: () => {
              delete started.llm;
              return provider.close();
            },
          });
          // The tool loop runs in the runtime group. The provider sends each turn.
          const client = modelClient({
            llm: provider,
            hooks: runHooks,
            tools: {
              forModel(names, toolOptions) {
                if (late.tools === undefined) throw new ZelkovaError('internal', 'The tools module has not started.');
                const toolSet = late.tools.forModel(names, toolOptions);
                return options.modelTools !== undefined ? options.modelTools(toolSet) : toolSet;
              },
            },
          });
          registries.container.provideLlm(() => client);
          started.llm = provider;
        }

        // Step 7: the browser module, the data contexts, the tools, the runtime with its
        // executor, the chat session manager and the scheduler. The browser module stops
        // after the runtime, and it releases its leases before the adapters close.
        step = 7;
        stoppers.push({ name: 'browser', stop: () => browser.close() });
        await browser.start();
        const data = createData({ contexts: registries.contexts, access: accessModule, settings: values.data, restrictModels: runHooks.restrictModels });
        const tools = createTools({
          tools: registries.tools,
          data,
          access: accessModule,
          hooks: runHooks,
          logger,
          settings: values.tools,
          ...clockOption,
        });
        late.tools = tools;
        const deps: ExecutorDeps = {
          instanceId: parts.instanceId,
          databaseUrl: access.databaseUrl,
          instantiate: (workflow) =>
            workflow.target === CheckSession
              ? new CheckSession(browser.checkSession)
              : registries.container.get(workflow.target as unknown as Constructor<WorkflowInstance>),
          tools: runtimeTools(tools),
          out,
        };
        const executor = options.executor !== undefined ? options.executor(deps) : defaultExecutor(deps);
        const runtime = await createRuntime({
          store,
          connection: access.connection,
          logger,
          access: accessModule,
          workflows: registries.workflows,
          executor,
          settings: { ...values.runtime, ...values.router },
          publicUrl: values.server.publicUrl,
          reloginRule: browser.reloginRule,
          metrics,
          instance: { id: parts.instanceId, host: hostname(), version: parts.version },
          instanceClock: options.instanceLockClock ?? options.clock ?? systemClock,
          ...clockOption,
          ...quiet,
        });
        started.runtime = runtime;
        // createRuntime got the rule source before its executor started. From now on, each
        // save of a session also answers the re-login waits of its connection.
        browser.useRelogins(runtime.relogins);
        // A suspension cancels each unfinished run of the account (SPECS.md, "Cancellation").
        // Identity emits the event after the commit, on the instance that suspended the account.
        let runtimeOpen = true;
        identity.on('account.suspended', (accountId) => {
          if (!runtimeOpen) return;
          runtime.cancelRunsOf(accountId).catch((error: unknown) => {
            writeLine(out, 'runtime', 'error', 'The runtime did not cancel the runs of a suspended account.', {
              accountId,
              error: (error as Error).message,
            });
          });
        });
        // The logger's query needs access management and the starters of the runs.
        logger.attachReader({ access: accessModule, runStarters: (ids) => runStarters(store, ids) });
        // The runtime hands back its runs. Then the logger flushes, before the adapters close.
        stoppers.push({
          name: 'runtime',
          stop: async () => {
            runtimeOpen = false;
            await runtime.close();
            await closeLogger();
          },
        });
        // The retention job starts after the runtime, because a before-delete hook can need
        // the runtime. So the job also stops before the runtime.
        const retention = startRetentionJob({ db: store.db, contributions, settings: values.store, ...clockOption, ...quiet });
        stoppers.push({ name: 'retention', stop: () => retention.stop() });
        const provider = llm;
        const chat = createChat({
          router: runtime.router,
          runs: runtime.runs,
          records: runtime.records,
          publicUrl: values.server.publicUrl.replace(/\/+$/, ''),
          links: identity.links,
          llm: provider === null ? null : { forChat: (caller) => chatClient(provider, caller) },
          store,
          settings: values.chat,
          timerClock: options.instanceLockClock ?? options.clock ?? systemClock,
          ...clockOption,
          ...quiet,
        });
        // The server stops first and ends its long polls. Then the relays stop, before the runtime.
        stoppers.push({ name: 'chat', stop: async () => chat.close() });
        // From now on, an expired browser session sends the re-login notice to its owner.
        browser.useNotices(chat.notify);
        // The scheduler starts last, so it stops first after the server: no tick submits a run
        // while the runtime hands back its runs. Its ticks use `clock`, so `clock.advance` of
        // the testing module fires them.
        const scheduler = createScheduler({
          store,
          logger,
          access: accessModule,
          router: runtime.router,
          workflows: registries.workflows,
          settings: values.scheduler,
          ...clockOption,
          ...quiet,
        });
        stoppers.push({ name: 'scheduler', stop: () => scheduler.close() });
        // The first tick comes one scheduler.tick later, so the check records agree with the rows before it.
        await browser.useSchedules(scheduler.managed);
        // A suspension disables each schedule that runs as the account (SPECS.md, "Scheduled tasks").
        identity.on('account.suspended', (accountId) => {
          scheduler.pauseSchedulesOf(accountId).catch((error: unknown) => {
            writeLine(out, 'scheduler', 'error', 'The scheduler did not disable the schedules of a suspended account.', {
              accountId,
              error: (error as Error).message,
            });
          });
        });

        // Step 8: the entry points. `/readyz` answers 200 only from now.
        step = 8;
        const consoleRoot = consoleRootOf(options, values.console);
        // The adapters start after the server, so the server reads their state through this variable.
        let chatAdapters: LocalChatAdapters | null = null;
        const server = createServer({
          identity,
          access: accessModule,
          router: runtime.router,
          runs: runtime.runs,
          logger,
          store,
          llm,
          tools,
          chat,
          schedules: scheduler.admin,
          browser: browser.connections,
          settings: values.server,
          console: values.console,
          mcp: values.mcp,
          version: parts.version,
          contributions,
          pendingAdapterMigrations: () => accessModule.pendingMigrations(),
          chatAdapters: () => chatAdapters?.states() ?? [],
          metrics,
          ...(consoleRoot !== null ? { consoleRoot, builtInConsole: resolve(consoleRoot) === resolve(CONSOLE_ROOT) } : {}),
          ...(options.host !== undefined ? { host: options.host } : {}),
          ...clockOption,
          ...quiet,
        });
        stoppers.push({ name: 'server', stop: () => server.close() });
        await server.listen();
        // The adapters in the process start after the server and stop before it, so the events in progress finish (#832).
        const requireFromProject = createRequire(join(options.cwd ?? process.cwd(), 'package.json'));
        chatAdapters = startChatAdapters({
          entries: values.chat.adapters ?? [],
          load: async (pkg) => ((await import(pathToFileURL(requireFromProject.resolve(pkg)).href)) as { default: never }).default,
          lock: (name) => tryHoldAdvisoryLock(store.db, name),
          secrets: store.secrets,
          credential: async (name) => {
            const { registration, credential } = await identity.localAdapterCredential(name);
            return { credential, autoLinkByEmail: registration.autoLinkByEmail };
          },
          fetch: injectFetch(server.fastify),
          clock: options.instanceLockClock ?? options.clock ?? systemClock,
          out,
          instance: parts.instanceId,
        });
        const localChatAdapters = chatAdapters;
        stoppers.push({ name: 'chat adapters', stop: () => localChatAdapters.close() });

        modules = { store, logger, identity, access: accessModule, llm, runtime, chat, scheduler, browser, server };
        state = 'started';
        if (options.handleSignals !== false) removeSignals = handleSignals(app, out);
        writeLine(out, 'app', 'info', 'Zelkova started.', { version: parts.version, instance: parts.instanceId, workflows: registries.workflows.all().length });
      } catch (error) {
        await stopModules();
        state = 'stopped';
        if (error instanceof StartupError) throw error;
        throw new StartupError(step, problemsOf(error), { cause: error, exitCode: 1 });
      }
    },

    stop() {
      if (stopping !== null) return stopping;
      if (state === 'created' || state === 'stopped') {
        state = 'stopped';
        return Promise.resolve();
      }
      state = 'stopping';
      removeSignals?.();
      stopping = (async () => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timerMs(shutdownTimeoutMs));
          timer.unref();
        });
        const result = await Promise.race([stopModules().then(() => 'done' as const), timeout]);
        clearTimeout(timer);
        state = 'stopped';
        modules = null;
        if (result === 'timeout') {
          throw new ShutdownError(`The shutdown took longer than app.shutdownTimeout (${values.app.shutdownTimeout}).`);
        }
      })();
      return stopping;
    },
  };
  return app;
}

/**
 * Step 4: takes the session advisory lock `zelkova.instance.<instance id>`. The lock
 * stays while the instance runs, so a second instance with the same ID cannot start.
 * @throws {StartupError} with the exit code 2 if a different instance holds the lock.
 */
async function holdInstanceLock(store: OpenSystemStore, instanceId: string): Promise<HeldLock> {
  const lock = await tryHoldAdvisoryLock(store.db, `zelkova.instance.${instanceId}`);
  if (lock !== null) return lock;
  throw new StartupError(
    4,
    [
      `A different instance runs with the instance ID "${instanceId}". ` +
        'Give each instance its own ZELKOVA_INSTANCE_ID, or stop the other instance.',
    ],
    { exitCode: 2 },
  );
}

/** The time between two checks of the lock on the instance ID: the default of `runtime.heartbeat`. */
export const INSTANCE_LOCK_CHECK_MS = 10_000;

interface InstanceLockWatch {
  store: OpenSystemStore;
  instanceId: string;
  lock: HeldLock;
  clock: Clock;
  out: OutputLine;
  /** Called once, when a different session holds the lock after its loss. */
  onTaken: () => void;
}

/**
 * Checks the lock on the instance ID every `INSTANCE_LOCK_CHECK_MS`. If the server
 * ended the connection of the lock, PostgreSQL released the lock. The watch then
 * takes the lock again. If a different session holds it, the watch logs an error and
 * calls `onTaken`. If the store is not reachable, the watch tries again at the next check.
 * @returns `stop`, which ends the checks and releases the lock.
 */
function watchInstanceLock(watch: InstanceLockWatch): { stop(): Promise<void> } {
  const { store, instanceId, clock, out } = watch;
  const name = `zelkova.instance.${instanceId}`;
  let lock: HeldLock | null = watch.lock;
  let stopped = false;
  let timer: Timer | null = null;
  let current: Promise<void> = Promise.resolve();

  const check = async (): Promise<void> => {
    if (lock !== null && (await lock.check())) return;
    if (lock !== null) {
      lock = null;
      writeLine(out, 'app', 'warn', 'The instance lost the lock of its instance ID. The connection of the lock ended.', {
        instance: instanceId,
      });
    }
    if (stopped) return;
    let taken: HeldLock | null;
    try {
      taken = await tryHoldAdvisoryLock(store.db, name);
    } catch (error) {
      writeLine(out, 'app', 'warn', 'The instance cannot take the lock of its instance ID again. It tries again at the next check.', {
        instance: instanceId,
        error: (error as Error).message,
      });
      return;
    }
    if (stopped) {
      await taken?.release();
      return;
    }
    if (taken !== null) {
      lock = taken;
      writeLine(out, 'app', 'info', 'The instance took the lock of its instance ID again.', { instance: instanceId });
      return;
    }
    stopped = true;
    writeLine(
      out,
      'app',
      'error',
      `A different instance took the lock of the instance ID "${instanceId}" after this instance lost it. This instance stops. ` +
        'Give each instance its own ZELKOVA_INSTANCE_ID.',
      { instance: instanceId },
    );
    watch.onTaken();
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = clock.setTimeout(() => {
      timer = null;
      current = check().then(schedule, (error: unknown) => {
        writeLine(out, 'app', 'error', 'The check of the lock of the instance ID failed.', { instance: instanceId, error: (error as Error).message });
        schedule();
      });
    }, INSTANCE_LOCK_CHECK_MS);
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      timer?.cancel();
      timer = null;
      await current;
      const held = lock;
      lock = null;
      await held?.release();
    },
  };
}

function defaultExecutor(deps: ExecutorDeps): ExecutorFactory {
  if (deps.databaseUrl === null) {
    throw new StartupError(7, ['The DBOS executor needs ZELKOVA_DATABASE_URL. A test that gives a connection must also give an executor.'], {
      exitCode: 1,
    });
  }
  return dbosExecutor({
    instanceId: deps.instanceId,
    databaseUrl: deps.databaseUrl,
    instantiate: deps.instantiate,
    tools: deps.tools,
    out: deps.out,
  });
}

/**
 * On the first SIGTERM or SIGINT, the application stops, and the process exits with
 * the code 0, or 1 if the shutdown failed or took too long. A second signal exits at once.
 */
function handleSignals(app: ZelkovaApplication, out: OutputLine): () => void {
  let received = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (received) {
      writeLine(out, 'app', 'warn', 'A second signal arrived. The process exits now.', { signal });
      process.exit(1);
    }
    received = true;
    writeLine(out, 'app', 'info', 'Zelkova stops.', { signal });
    app.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        writeLine(out, 'app', 'error', (error as Error).message);
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  return () => {
    // The handler stays for the second signal while the shutdown runs.
    if (received) return;
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  };
}
