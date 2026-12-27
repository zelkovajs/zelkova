import { z } from 'zod';

import { ACCESS_SETTING_DEFAULTS } from './access/index.js';
import type { AccessSettingsInput } from './access/index.js';
import { BROWSER_SETTING_DEFAULTS } from './browser/index.js';
import type { BrowserSettingsInput } from './browser/index.js';
import { CHAT_SETTING_DEFAULTS } from './chat/index.js';
import type { ChatSettingsInput } from './chat/index.js';
import { DATA_SETTING_DEFAULTS } from './data/index.js';
import type { DataSettingsInput } from './data/index.js';
import { IDENTITY_SETTING_DEFAULTS } from './identity/index.js';
import type { IdentitySettingsInput } from './identity/index.js';
import { LLM_SETTING_DEFAULTS } from './llm/index.js';
import type { LlmSettingsInput } from './llm/index.js';
import { LOG_SETTING_DEFAULTS } from './logger/index.js';
import type { LogSettingsInput } from './logger/index.js';
import { RUNTIME_SETTING_DEFAULTS } from './runtime/index.js';
import type { RuntimeSettingsInput } from './runtime/index.js';
import { CONSOLE_SETTING_DEFAULTS, SERVER_SETTING_DEFAULTS } from './server/index.js';
import type { ConsoleSettingsInput, ServerSettingsInput } from './server/index.js';
import { MCP_SETTING_DEFAULTS } from './mcp/index.js';
import type { McpSettingsInput } from './mcp/index.js';
import { SCHEDULER_SETTING_DEFAULTS } from './scheduler/index.js';
import type { SchedulerSettingsInput } from './scheduler/index.js';
import { STORE_SETTING_DEFAULTS } from './store/index.js';
import type { StoreSettingsInput } from './store/index.js';
import { TOOL_SETTING_DEFAULTS } from './tools/index.js';
import type { ToolSettingsInput } from './tools/index.js';
import { DURATION_PATTERN, positiveDuration } from './contracts/index.js';
import type { Duration } from './contracts/index.js';

import { TELEMETRY_SETTING_DEFAULTS } from './telemetry.js';
import type { TelemetrySettingsInput } from './telemetry.js';

// One zod schema for each section of `zelkova.config.ts` that the code reads. The
// modules export their settings types and defaults, but no zod schemas. So this file
// holds the schema of each section, and the startup checks of each module run after
// the zod validation. A section of a later milestone is not here, so a value in it
// stops startup as an unknown key.

/** The settings of the application module itself. */
export interface AppSettingsInput {
  /** `app.shutdownTimeout`: the limit of the whole shutdown. */
  shutdownTimeout?: Duration;
  /** Each other key under `app` belongs to the application, which reads it with `setting('app.*')`. */
  [key: string]: unknown;
}

/** The input of `defineConfig`: the content of `zelkova.config.ts`. */
export interface ZelkovaConfigInput {
  store?: StoreSettingsInput;
  logs?: LogSettingsInput;
  identity?: Omit<IdentitySettingsInput, 'publicUrl'>;
  runtime?: Omit<RuntimeSettingsInput, 'startRate'>;
  router?: { startRate?: number };
  access?: AccessSettingsInput;
  llm?: LlmSettingsInput;
  tools?: ToolSettingsInput;
  data?: DataSettingsInput;
  server?: Partial<ServerSettingsInput>;
  console?: ConsoleSettingsInput;
  mcp?: McpSettingsInput;
  chat?: ChatSettingsInput;
  scheduler?: SchedulerSettingsInput;
  browser?: BrowserSettingsInput;
  telemetry?: TelemetrySettingsInput;
  app?: AppSettingsInput;
}

/** The configuration after the merge and the validation. `server.publicUrl` is then set. */
export interface ZelkovaConfig extends Required<Omit<ZelkovaConfigInput, 'server' | 'telemetry' | 'app'>> {
  server: ServerSettingsInput;
  telemetry: TelemetrySettingsInput & { interval: Duration };
  app: AppSettingsInput & { shutdownTimeout: Duration };
}

export const APP_SETTING_DEFAULTS = { shutdownTimeout: '45s' } as const;

const duration = z.string().regex(DURATION_PATTERN, 'Use a whole number and a unit: ms, s, m, h or d.');
const count = z.number();
/** A duration longer than 0ms. The check uses `positiveDuration`, as each module does for its own durations. */
const positive = duration.refine((value) => {
  try {
    positiveDuration('', value);
    return true;
  } catch {
    return false;
  }
}, 'Use a duration longer than 0ms.');

/** The rule for an `https` source of `console.csp`. */
const CSP_HTTPS = 'Use an `https` source with a host, such as `https://cdn.example.com`.';

/** An optional setting and its description. The reference page of the website shows the description. */
function optional<T extends z.ZodType>(type: T, description: string): z.ZodOptional<T> {
  return type.optional().describe(description);
}

// Each setting has a description. The configuration reference of the website shows
// it, and a test fails if a setting has none.
export const CONFIG_SCHEMA = z.strictObject({
  store: z.strictObject({
    pool: z
      .strictObject({ max: optional(count, 'The most connections in the database pool of one instance. Use 2 or more.') })
      .optional(),
    statementTimeout: optional(duration, 'The longest time of one SQL statement of the store.'),
    secretCheckInterval: optional(duration, 'The time between two checks of the secret store for a changed value. Use 5m or more.'),
    dataKeyRotation: optional(duration, 'The age of the active data key that makes an instance make a new data key.'),
    retention: z
      .strictObject({
        interval: optional(duration, 'The time between two runs of the retention job.'),
        batchSize: optional(count, 'The number of rows that the retention job deletes in one batch.'),
        maxRuntime: optional(duration, 'The limit of one run of the retention job.'),
      })
      .optional(),
  }),
  logs: z.strictObject({
    flushInterval: optional(duration, 'The time between two writes of the log buffer to the database.'),
    batchSize: optional(count, 'The most log entries in one write to the database.'),
    bufferMax: optional(count, 'The most log entries in the buffer. When the buffer is full, the logger drops the oldest entries.'),
    shutdownFlush: optional(duration, 'The longest time that the shutdown waits for the logger to write its buffer.'),
    retention: optional(duration, 'How long a log entry without a run stays. An `admin` entry does not use this setting.'),
    maxDataBytes: optional(count, 'The largest `data` of a log entry, in bytes. The logger cuts a larger `data`.'),
    stdout: optional(z.boolean(), 'If true, the logger also writes each log entry to standard output.'),
  }),
  identity: z.strictObject({
    session: z
      .strictObject({
        lifetime: optional(duration, 'How long a session stays valid after it starts or extends. Use 1 second or more.'),
        extendAfter: optional(
          duration,
          'The time after the last extension of a session, after which a request extends the session. Use a value shorter than `identity.session.lifetime`.',
        ),
      })
      .optional(),
    password: z.strictObject({ minLength: optional(count, 'The fewest characters in a password.') }).optional(),
    requireMfaForAdmins: optional(
      z.boolean(),
      'If true, an owner or an administrator gets a session only with a passkey or a TOTP code. A person with neither enrolls one at `/enroll`.',
    ),
    signIn: z
      .strictObject({
        maxFailures: optional(
          count,
          'The most failed sign-ins for one email in 15 minutes. After that, identity refuses each sign-in for that email for 15 minutes.',
        ),
      })
      .optional(),
    invitationTtl: optional(
      duration,
      'How long an invitation from `invite` or `reissueInvite` stays valid. Use 1 second or more. The invitation of the first owner stays valid for 24 hours.',
    ),
    linkChallengeTtl: optional(
      duration,
      'How long a link URL that a chat bot gives to an unlinked chat account stays valid. The six-digit code of the link stays valid for the same time. Use 1 second or more.',
    ),
    oauth: z
      .strictObject({
        accessTokenTtl: optional(duration, 'How long an OAuth access token for an MCP client or a program stays valid. Use 1 second or more.'),
        refreshTokenTtl: optional(
          duration,
          'How long an OAuth refresh token stays valid. Each use of a refresh token replaces it with a new one. Use 1 second or more.',
        ),
      })
      .optional(),
    linkProviders: optional(
      z.array(
        z.strictObject({
          provider: z.enum(['slack', 'discord', 'oidc']),
          issuer: z.string().optional(),
          clientId: z.string(),
          clientSecret: z.string(),
        }),
      ),
      'The chat services that a person can link from the Connections page, each with the client of its sign-in. ' +
        '`oidc` is a generic OpenID Connect provider and needs `issuer`. ' +
        '`clientSecret` names a stored secret, such as `identity.link.slack`. ' +
        'The redirect URL of the client is `<publicUrl>/account/link-callback`.',
    ),
  }),
  runtime: z.strictObject({
    maxRunning: optional(count, 'The most runs that execute on one instance at the same time.'),
    heartbeat: optional(duration, 'The time between two heartbeats of an instance in the `instances` table.'),
    instanceTimeout: optional(
      duration,
      'The time without a heartbeat after which the other instances recover the runs of an instance. Use at least three times `runtime.heartbeat`.',
    ),
    sweepInterval: optional(duration, 'The time between two passes of the sweeper, which recovers the runs of stopped and lost instances.'),
    shutdownGrace: optional(duration, 'The time that the runs get at shutdown before the instance stops its workflow engine.'),
    defaultRunTimeout: optional(duration, 'The time limit of a run whose workflow gives no timeout.'),
    defaultStepTimeout: optional(duration, 'The time limit of a step that gives no timeout.'),
    defaultWaitTimeout: optional(duration, 'The time limit of a wait that gives no timeout.'),
    defaultRetry: z
      .strictObject({
        attempts: optional(count, 'The number of attempts of a step that gives no `retry` option. The first attempt counts.'),
        initial: optional(duration, 'The wait before the first retry of a step that gives no `retry` option.'),
        max: optional(duration, 'The longest wait between two attempts of a step that gives no `retry` option.'),
      })
      .optional(),
    maxStepResultBytes: optional(count, 'The largest result of a step, as JSON, in bytes.'),
    defaultRetention: optional(duration, 'How long a finished run stays when its workflow gives no retention.'),
    maxInputBytes: optional(count, 'The largest input of a run, in bytes.'),
  }),
  router: z.strictObject({
    startRate: optional(count, 'The most runs that one account can start in one minute on one instance.'),
  }),
  access: z.strictObject({
    credentialDrainTimeout: optional(
      duration,
      'The longest time that an old data or storage adapter stays open for its operations after a credential changes.',
    ),
  }),
  llm: z.strictObject({
    defaultModel: optional(z.string(), 'The registered model that a call uses when it names no model.'),
    defaultMaxOutputTokens: optional(count, 'The most output tokens of one model turn when the call gives no limit.'),
    defaultMaxTurns: optional(count, 'The most model turns in the tool loop when the call gives no limit.'),
    callTimeout: optional(duration, 'The time limit of one adapter call.'),
    retry: z
      .strictObject({ attempts: optional(count, 'The most adapter calls for one turn. The first call counts.') })
      .optional(),
    credentialDrainTimeout: optional(
      duration,
      'The longest time that an old adapter stays open for its calls after a key changes.',
    ),
  }),
  tools: z.strictObject({
    maxResultBytes: optional(count, 'The most bytes of the JSON text of a tool result.'),
    approvalInputPreview: optional(
      count,
      'The most characters of the input that the approval question of a tool call by a model shows.',
    ),
  }),
  data: z.strictObject({
    maxFileBytes: optional(count, 'The largest file body that a file context puts, in bytes.'),
    list: z
      .strictObject({
        defaultLimit: optional(count, 'The number of files on one page of a file list when the call gives no limit.'),
        maxLimit: optional(count, 'The most files on one page of a file list. A larger limit becomes this value.'),
      })
      .optional(),
  }),
  server: z.strictObject({
    publicUrl: z.string().describe('The public URL of the application. Use `https`, except for `localhost`.'),
    port: optional(count, 'The TCP port of the web server.'),
    allowedOrigins: optional(
      z.array(z.string()),
      'More origins that can use cookie sessions. The origin of `server.publicUrl` can always use them.',
    ),
    trustProxy: optional(
      z.union([z.boolean(), z.array(z.string())]),
      '`true`, or the addresses of the proxies to trust for the IP address of the client.',
    ),
    maxBodyBytes: optional(count, 'The largest request body, in bytes.'),
    requestTimeout: optional(duration, 'The time limit of one request.'),
    shutdownGrace: optional(duration, 'The time that open connections get at shutdown before the server closes them.'),
  }),
  console: z.strictObject({
    enabled: optional(z.boolean(), 'If it is `false`, the web server serves no console. The API stays.'),
    root: optional(
      z.string(),
      'The directory of a custom console, relative to the project root. The directory must hold `index.html`. ' +
        'Without this setting, the web server serves the built-in console.',
    ),
    title: optional(
      z.string(),
      'The name of the built-in console. The console shows it in the page title, in the header, on the consent page and on the Connections page. ' +
        'It does not change a custom console.',
    ),
    links: optional(
      z.array(z.strictObject({ label: z.string(), href: z.string() })),
      'The links of the built-in console. The sidebar shows each link after Home and Inbox. The Apps page at `/` shows the console first, then each link. ' +
        'With no link, `/` redirects to Home at `/home`. Each link holds a `label` and an `href`. ' +
        'The `href` is a path on the origin of the console, such as `/services/`, or an `https` URL. ' +
        'The environment variable holds a JSON array.',
    ),
    csp: z
      .strictObject({
        scriptSrc: optional(z.array(z.string()), `More sources for \`script-src\`. ${CSP_HTTPS} A hash such as \`'sha256-<base64>'\` is also valid.`),
        styleSrc: optional(z.array(z.string()), `More sources for \`style-src\`. ${CSP_HTTPS} A hash such as \`'sha256-<base64>'\` is also valid.`),
        imgSrc: optional(z.array(z.string()), `More sources for \`img-src\`. ${CSP_HTTPS} \`data:\` is also valid.`),
        fontSrc: optional(z.array(z.string()), `More sources for \`font-src\`. ${CSP_HTTPS} \`data:\` is also valid.`),
        mediaSrc: optional(z.array(z.string()), `More sources for \`media-src\`. ${CSP_HTTPS} \`data:\` is also valid.`),
        connectSrc: optional(
          z.array(z.string()),
          'More sources for `connect-src`. Use an `https` or `wss` source with a host, such as `https://api.example.com`.',
        ),
      })
      .optional(),
  }),
  mcp: z.strictObject({
    quickRunWait: optional(
      duration,
      'How long an MCP tool call waits for its run. A run that ends in this time returns its result. For each other run, the client gets a task, or a message if it does not declare the MCP Tasks extension. With `0s`, the call does not wait.',
    ),
    toolsListTtl: optional(duration, 'How long an MCP client may keep the list of tools. `0s` lets it keep no list.'),
  }),
  chat: z.strictObject({
    model: optional(z.string(), 'The registered model of the chat session manager. The default is `llm.defaultModel`.'),
    maxTurns: optional(count, 'The most model turns of one chat conversation without a valid proposal. Then the reply lists the workflows.'),
    maxMessages: optional(count, 'The most messages that one chat conversation keeps.'),
    sessionTimeout: optional(duration, 'A chat conversation with no message for this time expires, and nothing starts.'),
    messageRate: optional(count, 'The most chat messages of one account in one minute.'),
    yesWords: optional(z.array(z.string()), 'A reply that is exactly one of these words starts the proposed run. Case does not matter.'),
    noWords: optional(z.array(z.string()), 'A reply that is exactly one of these words closes the conversation. Case does not matter.'),
    maxResultChars: optional(count, 'The most characters of the run result in a result item of the chat outbox. A longer result is cut.'),
    adapters: optional(
      z.array(z.strictObject({ registration: z.string(), package: z.string(), secrets: z.record(z.string(), z.string()).optional() })),
      'The chat service adapters that run in the instance process. Each entry names an adapter registration and the npm package of the adapter. ' +
        '`secrets` gives each option of the adapter from a stored secret: the key is the option, and the value is the name of the secret, ' +
        'such as `{ "botToken": "chat.slack.bot" }`. One instance at a time runs each adapter. The environment variable holds a JSON array.',
    ),
  }),
  scheduler: z.strictObject({
    tick: optional(positive, 'The time between two ticks of the scheduler on one instance. Each tick starts the runs of the due schedules.'),
    missedGrace: optional(positive, 'A due time older than this at a tick is missed. The `missed` policy of the schedule then applies.'),
    maxCatchUp: optional(count, 'The most missed due times of a `catch-up` schedule that one tick starts. The other missed due times are skipped.'),
    historyRetention: optional(positive, 'How long the scheduler keeps the record of a firing.'),
  }),
  browser: z.strictObject({
    queueTimeout: optional(positive, 'How long a browser operation waits for a free browser context of its connection. Then it fails with `source_unavailable`, and the step retries.'),
    leaseTtl: optional(positive, 'The life of a context lease that its instance does not renew, for example after a crash. At least `15s`.'),
    loginViewTimeout: optional(positive, 'The longest life of a login view. While a login view is open, a browser operation waits up to this time for its context.'),
    workerUrl: optional(
      z.url({ protocol: /^wss?$/, error: 'Use a ws or wss URL.' }),
      'The URL of the browser worker, for example `ws://browser-worker:3000/`. An application with a browser adapter needs it. `zelkova dev` starts a local worker when it is not set.',
    ),
    maxDownloadBytes: optional(count, 'The largest file that one browser operation downloads, in bytes. A larger download fails with `invalid_input`.'),
    workerIdleTimeout: optional(
      positive,
      'The instance closes its connection to the browser worker after this time with no browser operation, no session check and no open login view. The next call connects again. Without it, the connection stays open.',
    ),
    workerConnectTimeout: optional(positive, 'The longest time of one connect to the browser worker, and of one wait for a new browser context. A connect that takes longer fails with `source_unavailable`, and the step retries. If the worker does not open a context within this time, the call connects again once.'),
    workerMaxAge: optional(
      positive,
      'The maximum age of the connection to the browser worker. A new call after this age gets a new connection, and the old connection closes after its last call. Set it below the request timeout of the platform of the worker. Without it, the connection has no maximum age.',
    ),
  }),
  telemetry: z.strictObject({
    otlpEndpoint: optional(
      z.url({ protocol: /^https?$/, error: 'Use an http or https URL.' }),
      'The base URL of an OpenTelemetry collector, for example `http://collector:4318`. Without it, the instance exports no metrics.',
    ),
    interval: positive.describe('The time between two exports of the metrics.'),
  }),
  // Each other key under `app` belongs to the application.
  app: z.looseObject({
    shutdownTimeout: duration.describe('The limit of the whole shutdown. A longer shutdown ends the process with the exit code 1.'),
  }),
});

/** Validates the merged configuration once. Returns the problems, or the configuration. */
export function validateConfig(merged: unknown): { config: ZelkovaConfig } | { problems: string[] } {
  const result = CONFIG_SCHEMA.safeParse(merged);
  if (result.success) return { config: result.data as ZelkovaConfig };
  const problems: string[] = [];
  for (const issue of result.error.issues) {
    const path = issue.path.map(String).join('.');
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        const full = path === '' ? key : `${path}.${key}`;
        problems.push(`The setting ${full} is not known. Check the name for a typo.`);
      }
    } else if (issue.code === 'invalid_type' && valueAt(merged, issue.path) === undefined) {
      problems.push(`The setting ${path} is required.`);
    } else {
      problems.push(`The setting ${path} is not valid: ${issue.message}`);
    }
  }
  return { problems };
}

/** The value at a path of keys, or `undefined` if the path does not exist. */
export function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let current = value;
  for (const part of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[part];
  }
  return current;
}

/** How a `ZELKOVA__` variable turns into the type of its setting. */
export type LeafKind = 'string' | 'number' | 'boolean' | 'list' | 'boolean-or-list' | 'object-list';

/** The type of each setting that a `ZELKOVA__` variable can set, by path. `app.*` is free. */
export const SETTING_KINDS: ReadonlyMap<string, LeafKind> = new Map<string, LeafKind>([
  ['store.pool.max', 'number'],
  ['store.statementTimeout', 'string'],
  ['store.secretCheckInterval', 'string'],
  ['store.dataKeyRotation', 'string'],
  ['store.retention.interval', 'string'],
  ['store.retention.batchSize', 'number'],
  ['store.retention.maxRuntime', 'string'],
  ['logs.flushInterval', 'string'],
  ['logs.batchSize', 'number'],
  ['logs.bufferMax', 'number'],
  ['logs.shutdownFlush', 'string'],
  ['logs.retention', 'string'],
  ['logs.maxDataBytes', 'number'],
  ['logs.stdout', 'boolean'],
  ['identity.session.lifetime', 'string'],
  ['identity.session.extendAfter', 'string'],
  ['identity.password.minLength', 'number'],
  ['identity.requireMfaForAdmins', 'boolean'],
  ['identity.signIn.maxFailures', 'number'],
  ['identity.invitationTtl', 'string'],
  ['identity.linkChallengeTtl', 'string'],
  ['identity.oauth.accessTokenTtl', 'string'],
  ['identity.oauth.refreshTokenTtl', 'string'],
  ['identity.linkProviders', 'object-list'],
  ['runtime.maxRunning', 'number'],
  ['runtime.heartbeat', 'string'],
  ['runtime.instanceTimeout', 'string'],
  ['runtime.sweepInterval', 'string'],
  ['runtime.shutdownGrace', 'string'],
  ['runtime.defaultRunTimeout', 'string'],
  ['runtime.defaultStepTimeout', 'string'],
  ['runtime.defaultWaitTimeout', 'string'],
  ['runtime.defaultRetry.attempts', 'number'],
  ['runtime.defaultRetry.initial', 'string'],
  ['runtime.defaultRetry.max', 'string'],
  ['runtime.maxStepResultBytes', 'number'],
  ['runtime.defaultRetention', 'string'],
  ['runtime.maxInputBytes', 'number'],
  ['router.startRate', 'number'],
  ['access.credentialDrainTimeout', 'string'],
  ['llm.defaultModel', 'string'],
  ['llm.defaultMaxOutputTokens', 'number'],
  ['llm.defaultMaxTurns', 'number'],
  ['llm.callTimeout', 'string'],
  ['llm.retry.attempts', 'number'],
  ['llm.credentialDrainTimeout', 'string'],
  ['tools.maxResultBytes', 'number'],
  ['tools.approvalInputPreview', 'number'],
  ['data.maxFileBytes', 'number'],
  ['data.list.defaultLimit', 'number'],
  ['data.list.maxLimit', 'number'],
  ['server.publicUrl', 'string'],
  ['server.port', 'number'],
  ['server.allowedOrigins', 'list'],
  ['server.trustProxy', 'boolean-or-list'],
  ['server.maxBodyBytes', 'number'],
  ['server.requestTimeout', 'string'],
  ['server.shutdownGrace', 'string'],
  ['console.enabled', 'boolean'],
  ['console.root', 'string'],
  ['console.title', 'string'],
  ['console.links', 'object-list'],
  ['console.csp.scriptSrc', 'list'],
  ['console.csp.styleSrc', 'list'],
  ['console.csp.imgSrc', 'list'],
  ['console.csp.fontSrc', 'list'],
  ['console.csp.mediaSrc', 'list'],
  ['console.csp.connectSrc', 'list'],
  ['mcp.quickRunWait', 'string'],
  ['mcp.toolsListTtl', 'string'],
  ['chat.model', 'string'],
  ['chat.maxTurns', 'number'],
  ['chat.maxMessages', 'number'],
  ['chat.sessionTimeout', 'string'],
  ['chat.messageRate', 'number'],
  ['chat.yesWords', 'list'],
  ['chat.noWords', 'list'],
  ['chat.maxResultChars', 'number'],
  ['chat.adapters', 'object-list'],
  ['scheduler.tick', 'string'],
  ['scheduler.missedGrace', 'string'],
  ['scheduler.maxCatchUp', 'number'],
  ['scheduler.historyRetention', 'string'],
  ['browser.queueTimeout', 'string'],
  ['browser.leaseTtl', 'string'],
  ['browser.loginViewTimeout', 'string'],
  ['telemetry.otlpEndpoint', 'string'],
  ['telemetry.interval', 'string'],
  ['browser.workerUrl', 'string'],
  ['browser.maxDownloadBytes', 'number'],
  ['browser.workerIdleTimeout', 'string'],
  ['browser.workerConnectTimeout', 'string'],
  ['browser.workerMaxAge', 'string'],
  ['app.shutdownTimeout', 'string'],
]);

/** The defaults of each module, from its Configuration table. They are the first layer of the merge. */
export function moduleDefaults(): Record<string, unknown> {
  const { startRate, ...runtime } = RUNTIME_SETTING_DEFAULTS;
  return structuredClone({
    store: STORE_SETTING_DEFAULTS,
    logs: LOG_SETTING_DEFAULTS,
    identity: IDENTITY_SETTING_DEFAULTS,
    runtime,
    router: { startRate },
    access: ACCESS_SETTING_DEFAULTS,
    llm: LLM_SETTING_DEFAULTS,
    tools: TOOL_SETTING_DEFAULTS,
    data: DATA_SETTING_DEFAULTS,
    server: SERVER_SETTING_DEFAULTS,
    console: CONSOLE_SETTING_DEFAULTS,
    mcp: MCP_SETTING_DEFAULTS,
    chat: CHAT_SETTING_DEFAULTS,
    scheduler: SCHEDULER_SETTING_DEFAULTS,
    browser: BROWSER_SETTING_DEFAULTS,
    telemetry: TELEMETRY_SETTING_DEFAULTS,
    app: APP_SETTING_DEFAULTS,
  }) as Record<string, unknown>;
}
