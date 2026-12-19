import type { FastifyInstance } from 'fastify';

import type { ChatAdapterState, Clock, IdGenerator, Metrics } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { BrowserConnections } from '../browser/index.js';
import type { ChatSessionManager } from '../chat/index.js';
import type { IdentityModule } from '../identity/index.js';
import type { LlmProvider } from '../llm/index.js';
import type { Logger } from '../logger/index.js';
import type { McpSettingsInput } from '../mcp/settings.js';
import type { Router, Runs } from '../runtime/index.js';
import type { SchedulerAdmin } from '../scheduler/index.js';
import type { ToolsModule } from '../tools/index.js';
import type { OpenSystemStore, OutputLine, StoreContribution } from '../store/index.js';

import type { ConsoleSettingsInput, ServerSettingsInput } from './settings.js';

// `Server` is copied from SPECS.md, section "Entry points", part "2. Public interface".

export interface Server {
  listen(): Promise<void>;
  /** Stops accepting requests, reports not ready, and waits for in-flight requests up to server.shutdownGrace. */
  close(): Promise<void>;
}

/** The modules that the web server of milestone 1 calls. */
export interface ServerModules {
  identity: Pick<IdentityModule, 'authenticate' | 'accounts' | 'links' | 'grants' | 'admin' | 'httpHandler'>;
  access: Pick<AccessManagement, 'scope' | 'require' | 'requireAdministrator' | 'effectivePermissions' | 'explain' | 'roles' | 'connections'>;
  router: Router;
  runs: Runs;
  logger: Pick<Logger, 'query'>;
  store: Pick<OpenSystemStore, 'db' | 'health' | 'info' | 'secrets' | 'secretStoreStatus'>;
  /** The LLM provider, for `/v1/admin/models`. An application without models has none. */
  llm?: Pick<LlmProvider, 'models' | 'admin'> | null;
  /** The tools module, for `GET /v1/admin/contexts`. Without it, the route answers empty lists. */
  tools?: Pick<ToolsModule, 'describe'> | null;
  /**
   * The chat session manager, for `POST /v1/threads/{thread}/messages` and the outbox
   * routes. Without it, those routes answer `not_found`.
   */
  chat?: Pick<ChatSessionManager, 'handle' | 'handleUnlinked' | 'outbox' | 'ack'> | null;
  /** The admin methods of the scheduler, for `/v1/admin/schedules`. Without them, those routes answer `not_found`. */
  schedules?: SchedulerAdmin | null;
  /** Milestone 7: the browser connections, for `/v1/browser-connections`. Without them, those routes answer `not_found`. */
  browser?: BrowserConnections | null;
  /** The state of each entry of `chat.adapters` in this instance, for `GET /v1/admin/adapters`. Without it, the list is empty. */
  chatAdapters?: () => ChatAdapterState[];
}

/**
 * The input of `createServer`. The spec gives `createServer` the application. The
 * application module does not exist yet, so the server takes the modules that the
 * application will start.
 */
export interface ServerOptions extends ServerModules {
  /** The `server` settings of the configuration. */
  settings: ServerSettingsInput;
  /**
   * Each store contribution of the application. `/readyz` answers 503 while one of
   * their migrations is pending. Without the list, `/readyz` does not check migrations.
   */
  contributions?: readonly StoreContribution[];
  /**
   * The names of the adapters whose database lacks a migration, at the open or at a
   * call. `/readyz` answers 503 while one exists.
   */
  pendingAdapterMigrations?: () => readonly string[];
  /**
   * The directory of the console's static files. Without it, the server serves no
   * console, and an unknown path outside `/v1` is `not_found`.
   */
  consoleRoot?: string;
  /**
   * True if `consoleRoot` holds the built-in console. The server then writes
   * `console.title` into the page title of `index.html`. A custom console keeps its own.
   */
  builtInConsole?: boolean;
  /** The `console` settings of the configuration. `GET /v1/me` gives them to the console. */
  console?: ConsoleSettingsInput;
  /** The `mcp` settings of the configuration. */
  mcp?: McpSettingsInput;
  /** The version of the application. The MCP server gives it in its server info. The default is `0.0.0`. */
  version?: string;
  /** The address that `listen` binds. The default is `0.0.0.0`. */
  host?: string;
  clock?: Clock;
  /** Makes the request IDs. The default takes the ULID time from the clock. */
  ids?: IdGenerator;
  /** Receives each line for standard output: the access log and the errors. The default writes to standard output. */
  out?: OutputLine;
  /** Receives each answered request, with its route pattern. The default records nothing. */
  metrics?: Pick<Metrics, 'httpRequest'>;
}

/** A server that `createServer` made. */
export interface RunningServer extends Server {
  /** The Fastify instance, for `inject` in tests and for the address after `listen`. */
  readonly fastify: FastifyInstance;
}
